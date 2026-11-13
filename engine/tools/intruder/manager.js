/**
 * The Intruder manager (M9).
 *
 * One job = one template + a payload plan + a worker pool over the shared
 * sender. The manager owns the lifecycle (start, pause, resume, cancel),
 * persists the job and every result, and emits live progress on the bus.
 *
 * Safety: the target of the template is scope-checked *before* the pool
 * starts, so an out-of-scope job is refused outright rather than failing
 * request by request. The shared sender re-checks every single request
 * anyway (ADR-9 tier 2) — the manager check is an early, friendly refusal,
 * not the enforcement point.
 */

import { parseRequest, resolveTarget } from "../../http/parser.js";
import { matchScope } from "../../pipeline/scope.js";
import { AbortedError, sendRaw } from "../../pipeline/sender.js";
import { emitIntruderEvent } from "../../store/bus.js";
import {
	addAuditEntry,
	addIntruderResult,
	createIntruderJob,
	fillIntruderDiffs,
	getIntruderJob,
	listIntruderJobs,
	listIntruderResults,
	listScopeRules,
	updateIntruderJob,
} from "../../store/repo.js";
import {
	baselineDiff,
	compileMatchPattern,
	matchResponse,
	splitResponse,
} from "./diff.js";
import { applyProcessorsToSet, expandSource } from "./payloads.js";
import { PauseGate, runPool } from "./pool.js";
import { parseTemplate, renderTemplate } from "./template.js";

/**
 * @typedef {Object} IntruderConfig
 * @property {number} [concurrency] - parallel workers (default 1)
 * @property {number} [delay_ms] - pause after each request in a worker
 * @property {number} [rate_per_sec] - global requests-per-second ceiling
 * @property {boolean} [follow_redirects]
 * @property {number} [timeout_ms]
 * @property {boolean} [baseline] - send the unmodified template first (default true)
 */

/**
 * @typedef {Object} IntruderJobSpec
 * @property {Buffer} raw - template bytes (with § markers)
 * @property {"sniper" | "pitchfork" | "clusterbomb"} mode
 * @property {import("./payloads.js").PayloadSource[]} payload_sets
 * @property {import("./payloads.js").Processors} [processors]
 * @property {IntruderConfig} [config]
 * @property {string} [match_pattern]
 */

/**
 * @typedef {Object} PlannedRequest
 * @property {number} seq - position in the attack order
 * @property {number} position - the template position being attacked (-1 = all)
 * @property {Array<string | undefined>} values - one value per template position
 * @property {string} label - the payload as shown in the results table
 */

/**
 * Thrown when a job cannot be started (bad template, out of scope, no
 * payloads, ...).
 */
export class IntruderError extends Error {
	/**
	 * @param {string} message
	 * @param {string} [code]
	 */
	constructor(message, code = "invalid-job") {
		super(message);
		this.name = "IntruderError";
		this.code = code;
	}
}

/**
 * Expands the payload sets into the ordered list of requests.
 *
 * Sniper: the first payload set is used, one template position at a time —
 * the other positions keep their literal text.
 *
 * Pitchfork: with a single payload set, that set is injected into every
 * position at once. With several sets, set *i* feeds position *i* and the
 * sets are zipped — the longest set decides the request count and shorter
 * sets are cycled (like Burp), so one username with a password list still
 * tries every password.
 *
 * Cluster bomb: set *i* feeds position *i* and every combination is fired —
 * the product of the set sizes, like Burp (a 3x4 pair of sets plans 12
 * requests). The last position cycles fastest, so the request order reads
 * like an odometer. A position with no set of its own keeps its literal
 * text, and a position whose set is empty fires nothing (a set with no
 * payloads cannot be tried).
 * @param {"sniper" | "pitchfork" | "clusterbomb"} mode
 * @param {string[][]} sets - expanded payload sets
 * @param {number} positions - number of template positions
 * @returns {PlannedRequest[]}
 */
export function planRequests(mode, sets, positions) {
	/** @type {PlannedRequest[]} */
	const planned = [];
	if (positions === 0) return planned;
	if (mode === "sniper") {
		const set = sets[0] ?? [];
		for (let pos = 0; pos < positions; pos++) {
			for (const payload of set) {
				/** @type {Array<string | undefined>} */
				const values = [];
				for (let p = 0; p < positions; p++) {
					values.push(p === pos ? payload : undefined);
				}
				planned.push({
					seq: planned.length,
					position: pos,
					values,
					label: payload,
				});
			}
		}
		return planned;
	}
	if (mode === "clusterbomb") {
		// one set per position: the ones that have a set participate in the
		// odometer, the rest keep their literal text
		/** @type {Array<{ position: number, set: string[] }>} */
		const covered = [];
		for (let p = 0; p < positions; p++) {
			const set = sets[p];
			if (set === undefined) continue;
			if (set.length === 0) return planned; // an empty set fires nothing
			covered.push({ position: p, set });
		}
		if (covered.length === 0) return planned;
		/** @type {Map<number, number>} */
		const counters = new Map(covered.map((c) => [c.position, 0]));
		for (;;) {
			/** @type {Array<string | undefined>} */
			const values = [];
			/** @type {string[]} */
			const labels = [];
			for (let p = 0; p < positions; p++) {
				const set = sets[p];
				if (set === undefined) {
					values.push(undefined);
					continue;
				}
				const value = set[counters.get(p) ?? 0] ?? "";
				values.push(value);
				labels.push(value);
			}
			planned.push({
				seq: planned.length,
				position: -1,
				values,
				label: labels.join(" | "),
			});
			// odometer: the last covered position cycles fastest
			let carry = true;
			for (let k = covered.length - 1; k >= 0 && carry; k--) {
				const c = /** @type {{ position: number, set: string[] }} */ (
					covered[k]
				);
				const next = (counters.get(c.position) ?? 0) + 1;
				if (next < c.set.length) {
					counters.set(c.position, next);
					carry = false;
				} else {
					counters.set(c.position, 0);
				}
			}
			if (carry) break;
		}
		return planned;
	}
	if (sets.length <= 1) {
		const set = sets[0] ?? [];
		for (const payload of set) {
			planned.push({
				seq: planned.length,
				position: -1,
				values: Array.from({ length: positions }, () => payload),
				label: payload,
			});
		}
		return planned;
	}
	const count = Math.max(...sets.map((s) => s.length));
	for (let i = 0; i < count; i++) {
		/** @type {Array<string | undefined>} */
		const values = [];
		/** @type {string[]} */
		const labels = [];
		for (let p = 0; p < positions; p++) {
			const set = sets[p] ?? [];
			const value = set.length === 0 ? "" : set[i % set.length];
			values.push(value);
			labels.push(value);
		}
		planned.push({
			seq: planned.length,
			position: -1,
			values,
			label: labels.join(" | "),
		});
	}
	return planned;
}

/**
 * Owns the Intruder jobs of one engine process.
 */
export class IntruderManager {
	/**
	 * @param {object} opts
	 * @param {import("better-sqlite3").Database} opts.db
	 * @param {import("../../store/blobs.js").BlobStore | null} [opts.blobStore]
	 * @param {string} [opts.payloadDir] - where payload files are read from
	 * @param {import("../../pipeline/hooks.js").HookRegistry} [opts.hooks]
	 */
	constructor(opts) {
		this.db = opts.db;
		this.blobStore = opts.blobStore ?? null;
		this.payloadDir = opts.payloadDir ?? "data/payloads";
		this.hooks = opts.hooks ?? null;
		/** @type {Map<number, { controller: AbortController, gate: PauseGate, done: Promise<void> }>} */
		this.running = new Map();
	}

	/**
	 * Validates the template and resolves its target.
	 * @param {Buffer} raw
	 * @returns {{ scheme: "http" | "https", host: string, port: number, method: string, target: string }}
	 */
	resolveTargetOf(raw) {
		const headEnd = raw.indexOf("\r\n\r\n");
		if (headEnd === -1) {
			throw new IntruderError(
				"template has no blank line after the headers",
				"invalid-template",
			);
		}
		const req = parseRequest(raw);
		const target = resolveTarget(req);
		if (target === null) {
			throw new IntruderError(
				"template has no Host header and no absolute-form target",
				"invalid-template",
			);
		}
		return {
			scheme: req.target?.startsWith("https://") ? "https" : "http",
			host: target.host,
			port: target.port,
			method: req.method ?? "GET",
			target: target.path,
		};
	}

	/**
	 * Starts a job. The request returns as soon as the job is scheduled;
	 * progress arrives over the event bus and through the REST API.
	 * @param {IntruderJobSpec} spec
	 * @returns {number} the job id
	 */
	start(spec) {
		const parsed = parseTemplate(spec.raw);
		if (parsed.positions.length === 0) {
			throw new IntruderError(
				"the template has no payload position — mark one with §",
				"no-position",
			);
		}
		const resolved = this.resolveTargetOf(spec.raw);
		if (!matchScope(listScopeRules(this.db), resolved.host, resolved.target)) {
			throw new IntruderError(
				`target ${resolved.host}:${resolved.port}${resolved.target} is out of scope`,
				"out-of-scope",
			);
		}
		const processors = spec.processors ?? {};
		const sets = spec.payload_sets.map((source) =>
			applyProcessorsToSet(
				expandSource(source, { payloadDir: this.payloadDir }),
				processors,
			),
		);
		if (sets.length === 0 || sets.every((s) => s.length === 0)) {
			throw new IntruderError("no payloads to send", "no-payloads");
		}
		const planned = planRequests(spec.mode, sets, parsed.positions.length);
		if (planned.length === 0) {
			throw new IntruderError("nothing to send", "no-requests");
		}
		const config = spec.config ?? {};
		const jobId = createIntruderJob(this.db, {
			state: "running",
			mode: spec.mode,
			scheme: resolved.scheme,
			host: resolved.host,
			port: resolved.port,
			method: resolved.method,
			target: resolved.target,
			templateB64: spec.raw.toString("base64"),
			positions: parsed.positions.length,
			payloadCount: Math.max(...sets.map((s) => s.length)),
			config: {
				concurrency: config.concurrency ?? 1,
				delay_ms: config.delay_ms ?? 0,
				rate_per_sec: config.rate_per_sec ?? 0,
				follow_redirects: config.follow_redirects ?? false,
				timeout_ms: config.timeout_ms ?? 30_000,
				baseline: config.baseline ?? true,
			},
			processors,
			payloads: spec.payload_sets,
			matchPattern: spec.match_pattern ?? "",
			total: planned.length,
		});
		addAuditEntry(this.db, {
			actor: "user",
			action: "intruder-job-start",
			params: JSON.stringify({
				jobId,
				mode: spec.mode,
				host: resolved.host,
				port: resolved.port,
				target: resolved.target,
				requests: planned.length,
			}),
			resultSummary: `intruder job #${jobId} started`,
		});

		const controller = new AbortController();
		const gate = new PauseGate();
		const done = this.run({
			jobId,
			parsed,
			planned,
			config,
			matchPattern: spec.match_pattern ?? "",
			controller,
			gate,
		});
		this.running.set(jobId, { controller, gate, done });
		return jobId;
	}

	/**
	 * Runs the job: baseline request, then the pool.
	 * @param {object} opts
	 * @param {number} opts.jobId
	 * @param {import("./template.js").ParsedTemplate} opts.parsed
	 * @param {PlannedRequest[]} opts.planned
	 * @param {IntruderConfig} opts.config
	 * @param {string} opts.matchPattern
	 * @param {AbortController} opts.controller
	 * @param {PauseGate} opts.gate
	 */
	async run(opts) {
		const { jobId, parsed, planned, config, controller, gate } = opts;
		const re = compileMatchPattern(opts.matchPattern);
		/** @type {number | null} */
		let baselineLen = null;
		/** @type {number | null} */
		let baselineStatus = null;
		let completed = 0;
		let matched = 0;

		/** @param {number} seq @param {number} position @param {string} label @param {Buffer} raw */
		const send = async (seq, position, label, raw) => {
			try {
				const result = await sendRaw({
					db: this.db,
					blobStore: this.blobStore,
					raw,
					source: "intruder",
					followRedirects: config.follow_redirects ?? false,
					timeoutMs: config.timeout_ms,
					signal: controller.signal,
					...(this.hooks !== null ? { hooks: this.hooks } : {}),
				});
				const { body } = splitResponse(result.resRaw);
				const hit = matchResponse(re, result.resRaw);
				addIntruderResult(this.db, {
					jobId,
					seq,
					position,
					payload: label,
					flowId: result.flowId,
					status: result.status,
					resLen: body.length,
					diff: baselineDiff(baselineLen, body.length),
					matched: hit.matched,
					extracted: hit.extracted,
				});
				if (hit.matched) matched += 1;
				if (baselineLen === null) {
					baselineLen = body.length;
					baselineStatus = result.status;
					updateIntruderJob(this.db, jobId, {
						baselineStatus,
						baselineLen,
					});
					fillIntruderDiffs(this.db, jobId, baselineLen);
				}
			} catch (err) {
				if (err instanceof AbortedError) {
					addIntruderResult(this.db, {
						jobId,
						seq,
						position,
						payload: label,
						error: "aborted",
					});
					throw err;
				}
				addIntruderResult(this.db, {
					jobId,
					seq,
					position,
					payload: label,
					error: err instanceof Error ? err.message : String(err),
				});
			} finally {
				completed += 1;
				updateIntruderJob(this.db, jobId, { completed, matched });
				emitIntruderEvent({
					event: "progress",
					job_id: jobId,
					completed,
					total: planned.length,
					matched,
				});
			}
		};

		try {
			// baseline: the unmodified template, so the diff has a reference
			if ((config.baseline ?? true) && parsed.positions.length > 0) {
				const raw = renderTemplate(parsed, []);
				const result = await sendRaw({
					db: this.db,
					blobStore: this.blobStore,
					raw,
					source: "intruder",
					followRedirects: config.follow_redirects ?? false,
					timeoutMs: config.timeout_ms,
					signal: controller.signal,
					...(this.hooks !== null ? { hooks: this.hooks } : {}),
				});
				const { body } = splitResponse(result.resRaw);
				baselineLen = body.length;
				baselineStatus = result.status;
				updateIntruderJob(this.db, jobId, {
					baselineStatus,
					baselineLen,
				});
			}

			await runPool(
				planned,
				async (item) => {
					const raw = renderTemplate(parsed, item.values);
					await send(item.seq, item.position, item.label, raw);
				},
				{
					concurrency: config.concurrency ?? 1,
					delayMs: config.delay_ms ?? 0,
					ratePerSec: config.rate_per_sec ?? 0,
					signal: controller.signal,
					gate,
				},
			);
			const state = controller.signal.aborted ? "cancelled" : "done";
			updateIntruderJob(this.db, jobId, { state, completed, matched });
			emitIntruderEvent({
				event: "finished",
				job_id: jobId,
				state,
				completed,
				matched,
			});
		} catch (err) {
			const aborted = err instanceof AbortedError;
			const state = aborted ? "cancelled" : "error";
			updateIntruderJob(this.db, jobId, {
				state,
				completed,
				matched,
				error: aborted
					? "cancelled"
					: err instanceof Error
						? err.message
						: String(err),
			});
			emitIntruderEvent({
				event: "finished",
				job_id: jobId,
				state,
				completed,
				matched,
			});
		} finally {
			this.running.delete(jobId);
		}
	}

	/**
	 * Pauses a running job (workers block before their next request).
	 * @param {number} jobId
	 * @returns {boolean} true when the job was running
	 */
	pause(jobId) {
		const job = this.running.get(jobId);
		if (job === undefined) return false;
		job.gate.pause();
		updateIntruderJob(this.db, jobId, { state: "paused" });
		emitIntruderEvent({ event: "state", job_id: jobId, state: "paused" });
		return true;
	}

	/**
	 * Resumes a paused job.
	 * @param {number} jobId
	 * @returns {boolean} true when the job was running
	 */
	resume(jobId) {
		const job = this.running.get(jobId);
		if (job === undefined) return false;
		job.gate.resume();
		updateIntruderJob(this.db, jobId, { state: "running" });
		emitIntruderEvent({ event: "state", job_id: jobId, state: "running" });
		return true;
	}

	/**
	 * Cancels a running job. In-flight requests are aborted (the socket is
	 * destroyed and the flow ends `aborted`), so a cancel lands in well
	 * under a second.
	 * @param {number} jobId
	 * @returns {boolean} true when the job was running
	 */
	cancel(jobId) {
		const job = this.running.get(jobId);
		if (job === undefined) return false;
		job.gate.resume();
		job.controller.abort();
		emitIntruderEvent({ event: "state", job_id: jobId, state: "cancelled" });
		return true;
	}

	/**
	 * @param {number} jobId
	 * @returns {import("../../store/repo.js").IntruderJobRow | undefined}
	 */
	getJob(jobId) {
		return getIntruderJob(this.db, jobId);
	}

	/**
	 * @param {{ limit?: number, offset?: number }} [opts]
	 * @returns {import("../../store/repo.js").IntruderJobRow[]}
	 */
	listJobs(opts = {}) {
		return listIntruderJobs(this.db, opts);
	}

	/**
	 * @param {number} jobId
	 * @param {{
	 *   limit?: number,
	 *   offset?: number,
	 *   sort?: string,
	 *   order?: "asc" | "desc",
	 *   matchedOnly?: boolean,
	 }} [opts]
	 * @returns {import("../../store/repo.js").IntruderResultRow[]}
	 */
	listResults(jobId, opts = {}) {
		return listIntruderResults(this.db, jobId, opts);
	}

	/**
	 * @param {number} jobId
	 * @returns {boolean} true when the job is running in this process
	 */
	isRunning(jobId) {
		return this.running.has(jobId);
	}

	/**
	 * Waits for a job to finish (used by tests and by the CLI).
	 * @param {number} jobId
	 * @returns {Promise<void>}
	 */
	async wait(jobId) {
		const job = this.running.get(jobId);
		if (job === undefined) return;
		await job.done;
	}
}
