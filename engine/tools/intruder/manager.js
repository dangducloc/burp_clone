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
 *
 * Planning lives in ./plan.js (re-exported here) and the run loop in
 * ./run.js; this file owns lifecycle and validation.
 */

import { parseRequest, resolveTarget } from "../../http/parser.js";
import { matchScope } from "../../pipeline/scope.js";
import { explicitPort } from "../../pipeline/send_io.js";
import { emitIntruderEvent } from "../../store/bus.js";
import {
	addAuditEntry,
	createIntruderJob,
	getIntruderJob,
	listIntruderJobs,
	listIntruderResults,
	listScopeRules,
	updateIntruderJob,
} from "../../store/repo.js";
import { applyProcessorsToSet, expandSource } from "./payloads.js";
import { planRequests } from "./plan.js";
import { PauseGate } from "./pool.js";
import { runJob } from "./run.js";
import { parseTemplate } from "./template.js";

export { planRequests };

/**
 * @typedef {Object} IntruderConfig
 * @property {number} [concurrency] - parallel workers (default 1)
 * @property {number} [delay_ms] - pause after each request in a worker
 * @property {number} [rate_per_sec] - global requests-per-second ceiling
 * @property {boolean} [follow_redirects]
 * @property {number} [timeout_ms]
 * @property {boolean} [baseline] - send the unmodified template first (default true)
 * @property {"http" | "https"} [scheme] - explicit target scheme (Stage 0.2);
 *   required for origin-form templates, absolute-form templates state their own
 * @property {number} [port] - explicit target port, used when the template
 *   does not state one itself
 * @property {number[]} [macro_ids] - macros refreshed before EVERY request
 *   (Stage 0.7), so rotating CSRF tokens stay valid across iterations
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
 * Owns the Intruder jobs of one engine process.
 */
export class IntruderManager {
	/**
	 * @param {object} opts
	 * @param {import("better-sqlite3").Database} opts.db
	 * @param {import("../../store/blobs.js").BlobStore | null} [opts.blobStore]
	 * @param {string} [opts.payloadDir] - where payload files are read from
	 * @param {import("../../pipeline/hooks.js").HookRegistry} [opts.hooks]
	 * @param {import("../macro/manager.js").MacroManager | null} [opts.macros]
	 *   - owned by the engine; refreshes tokens before every request (0.7)
	 */
	constructor(opts) {
		this.db = opts.db;
		this.blobStore = opts.blobStore ?? null;
		this.payloadDir = opts.payloadDir ?? "data/payloads";
		this.hooks = opts.hooks ?? null;
		this.macros = opts.macros ?? null;
		/** @type {Map<number, { controller: AbortController, gate: PauseGate, done: Promise<void> }>} */
		this.running = new Map();
	}

	/**
	 * Validates the template and resolves its target. An origin-form template
	 * (no absolute-form request target) needs an explicit scheme hint — an
	 * implicit http default would silently downgrade https targets (Stage 0.2).
	 * @param {Buffer} raw
	 * @param {{ scheme?: "http" | "https", port?: number }} [hints]
	 * @returns {{ scheme: "http" | "https", host: string, port: number, method: string, target: string }}
	 */
	resolveTargetOf(raw, hints = {}) {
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
		const absoluteForm =
			req.target !== undefined && /^https?:\/\//i.test(req.target);
		if (!absoluteForm && hints.scheme === undefined) {
			throw new IntruderError(
				"target-ambiguous: origin-form template needs an explicit scheme (config.scheme) or absolute-form target bytes",
				"target-ambiguous",
			);
		}
		const scheme =
			!absoluteForm && hints.scheme !== undefined
				? hints.scheme
				: req.target?.startsWith("https://")
					? "https"
					: "http";
		const explicit = explicitPort(req);
		return {
			scheme,
			host: target.host,
			port: explicit ?? hints.port ?? (scheme === "https" ? 443 : 80),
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
		const config = spec.config ?? {};
		if (
			config.macro_ids !== undefined &&
			config.macro_ids.length > 0 &&
			this.macros === null
		) {
			throw new IntruderError(
				"macro refresh requested but the macro engine is not wired into this Intruder",
				"macro-refresh-unavailable",
			);
		}
		const resolved = this.resolveTargetOf(spec.raw, {
			scheme: config.scheme,
			port: config.port,
		});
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
				...(config.scheme !== undefined ? { scheme: config.scheme } : {}),
				...(config.port !== undefined ? { port: config.port } : {}),
				...(config.macro_ids !== undefined && config.macro_ids.length > 0
					? { macro_ids: config.macro_ids }
					: {}),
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
			macros: this.macros,
		});
		this.running.set(jobId, { controller, gate, done });
		return jobId;
	}

	/**
	 * Runs the job: baseline request, then the pool. The loop lives in
	 * ./run.js; this keeps the lifecycle handle in sync.
	 * @param {object} opts
	 * @param {number} opts.jobId
	 * @param {import("./template.js").ParsedTemplate} opts.parsed
	 * @param {import("./plan.js").PlannedRequest[]} opts.planned
	 * @param {IntruderConfig} opts.config
	 * @param {string} opts.matchPattern
	 * @param {AbortController} opts.controller
	 * @param {PauseGate} opts.gate
	 * @param {import("../macro/manager.js").MacroManager | null} [opts.macros]
	 */
	async run(opts) {
		await runJob({
			db: this.db,
			blobStore: this.blobStore,
			hooks: this.hooks,
			...opts,
			onSettled: () => this.running.delete(opts.jobId),
		});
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
	 * }} [opts]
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
