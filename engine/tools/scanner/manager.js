/**
 * The active scanner's manager (post-MVP backlog).
 *
 * A scan is a plan plus a worker pool over the shared sender — literally the
 * Intruder's pool, because the plan's own principle applies here too
 * ("Intruder = Repeater × N"): every probe goes through `sendRaw()`, which is
 * where the ADR-9 tier-2 scope block, byte-exact flow storage, FTS text
 * recording and the live bus meet. A scanner with its own socket would bypass
 * all four.
 *
 * Three gates stand between the caller and the target, all of them
 * engine-side (ADR-7, the M11 pattern):
 *
 *   1. **The plan hash.** The caller must echo the hash of the plan it was
 *      shown; a plan that changed between "yes" and the first payload is
 *      refused. The hash goes to `audit_log.confirmed_hash`.
 *   2. **The budget.** A plan bigger than `max_requests` is refused, and the
 *      refusal names the count, so raising the budget stays deliberate.
 *   3. **The sender's scope block.** Out-of-scope targets are refused even
 *      after the two gates above passed — the enforcement point, not a
 *      courtesy check.
 */

import { matchScope } from "../../pipeline/scope.js";
import { AbortedError, sendRaw } from "../../pipeline/sender.js";
import { emitScannerEvent } from "../../store/bus.js";
import {
	addAuditEntry,
	addScanFinding,
	createScanJob,
	getFlow,
	getFlowBody,
	getScanJob,
	listScanFindings,
	listScanJobs,
	listScopeRules,
	updateScanJob,
} from "../../store/repo.js";
import { splitResponse } from "../intruder/diff.js";
import { PauseGate, runPool } from "../intruder/pool.js";
import { checkById, selectChecks } from "./checks.js";
import {
	buildPlan,
	DEFAULT_MAX_REQUESTS,
	describeRequest,
	extractInsertionPoints,
	HARD_MAX_REQUESTS,
	renderProbe,
} from "./plan.js";

/**
 * Thrown when a scan cannot be planned or started. `plan` is attached for the
 * two failures the caller can fix (a missing confirmation, a budget that needs
 * raising), so an API can show exactly what would run.
 */
export class ScannerError extends Error {
	/**
	 * @param {string} message
	 * @param {string} [code]
	 * @param {{ plan?: import("./plan.js").ScanPlan }} [extra]
	 */
	constructor(message, code = "invalid-scan", extra = {}) {
		super(message);
		this.name = "ScannerError";
		this.code = code;
		if (extra.plan !== undefined) this.plan = extra.plan;
	}
}

/**
 * @typedef {Object} ScanConfig
 * @property {number} [concurrency]
 * @property {number} [delay_ms]
 * @property {number} [rate_per_sec]
 * @property {number} [timeout_ms]
 */

/**
 * @typedef {Object} ScanSpec
 * @property {number} flowId
 * @property {string[]} [checks] - check ids; undefined means "all"
 * @property {string[]} [points] - insertion point ids; undefined means "all"
 * @property {number} [maxRequests]
 * @property {ScanConfig} [config]
 * @property {string} [confirmHash]
 */

/**
 * Owns the scans of one engine process.
 */
export class ScannerManager {
	/**
	 * @param {object} opts
	 * @param {import("better-sqlite3").Database} opts.db
	 * @param {import("../../store/blobs.js").BlobStore | null} [opts.blobStore]
	 * @param {import("../../pipeline/hooks.js").HookRegistry} [opts.hooks]
	 */
	constructor(opts) {
		this.db = opts.db;
		this.blobStore = opts.blobStore ?? null;
		this.hooks = opts.hooks ?? null;
		/** @type {Map<number, { controller: AbortController, gate: PauseGate, done: Promise<void> }>} */
		this.running = new Map();
	}

	/**
	 * The raw request of a captured flow: the stored head plus the full body
	 * (from the blob store when it is large).
	 * @param {number} flowId
	 * @returns {Buffer}
	 */
	rawRequestOf(flowId) {
		const flow = getFlow(this.db, flowId);
		if (flow === undefined) {
			throw new ScannerError(`flow ${flowId} not found`, "no-flow");
		}
		const body = getFlowBody(this.db, this.blobStore, flowId, "req");
		return Buffer.concat([flow.req_head, body ?? Buffer.alloc(0)]);
	}

	/**
	 * Plans a scan without sending anything: which insertion points were
	 * found, which checks will run, how many requests that is, and the hash
	 * the caller has to confirm.
	 * @param {object} opts
	 * @param {number} opts.flowId
	 * @param {string[]} [opts.checks]
	 * @param {string[]} [opts.points]
	 * @returns {{ plan: import("./plan.js").ScanPlan, raw: Buffer }}
	 */
	planScan(opts) {
		const raw = this.rawRequestOf(opts.flowId);
		const target = describeRequest(raw);
		if (target === null) {
			throw new ScannerError(
				"the request has no resolvable target (no Host header, no absolute form)",
				"invalid-template",
			);
		}
		const allPoints = extractInsertionPoints(raw);
		const points =
			opts.points === undefined || opts.points.length === 0
				? allPoints
				: allPoints.filter((point) => opts.points?.includes(point.id));
		if (points.length === 0) {
			throw new ScannerError(
				allPoints.length === 0
					? "no insertion points in this request (query, body or Referer values)"
					: "none of the requested insertion points exist in this request",
				"no-points",
			);
		}
		const checks = selectChecks(opts.checks);
		if (checks.length === 0) {
			throw new ScannerError("no known checks selected", "no-checks");
		}
		return { plan: buildPlan({ raw, points, checks, target }), raw };
	}

	/**
	 * Starts a scan. Returns as soon as the scan is scheduled; progress
	 * arrives over the bus and through the REST API.
	 * @param {ScanSpec} spec
	 * @returns {number} the scan id
	 */
	start(spec) {
		const { plan, raw } = this.planScan(spec);
		const budget = spec.maxRequests ?? DEFAULT_MAX_REQUESTS;
		if (budget > HARD_MAX_REQUESTS) {
			throw new ScannerError(
				`max_requests ${budget} is above the hard cap of ${HARD_MAX_REQUESTS}`,
				"budget-too-large",
				{ plan },
			);
		}
		const needed = plan.total + plan.baseline;
		if (needed > budget) {
			throw new ScannerError(
				`this plan sends ${needed} requests (${plan.total} probes + 1 baseline), above the budget of ${budget} — raise max_requests deliberately or drop a check`,
				"budget-exceeded",
				{ plan },
			);
		}
		if (spec.confirmHash !== plan.hash) {
			throw new ScannerError(
				"the plan was not confirmed: send the plan's hash back in confirm_hash once the user approved it",
				"confirmation-required",
				{ plan },
			);
		}
		// a friendly early refusal; the sender is the enforcement point
		if (
			!matchScope(listScopeRules(this.db), plan.target.host, plan.target.target)
		) {
			throw new ScannerError(
				`target ${plan.target.host}:${plan.target.port}${plan.target.target} is out of scope`,
				"out-of-scope",
				{ plan },
			);
		}

		const config = spec.config ?? {};
		const scanId = createScanJob(this.db, {
			flowId: spec.flowId,
			scheme: plan.target.scheme,
			host: plan.target.host,
			port: plan.target.port,
			method: plan.target.method,
			target: plan.target.target,
			requestB64: raw.toString("base64"),
			planHash: plan.hash,
			checks: plan.checks,
			points: plan.points,
			config: {
				concurrency: config.concurrency ?? 1,
				delay_ms: config.delay_ms ?? 0,
				rate_per_sec: config.rate_per_sec ?? 0,
				timeout_ms: config.timeout_ms ?? 30_000,
				max_requests: budget,
			},
			total: plan.total,
		});
		addAuditEntry(this.db, {
			actor: "user",
			action: "scanner-start",
			params: JSON.stringify({
				scanId,
				flowId: spec.flowId,
				host: plan.target.host,
				port: plan.target.port,
				target: plan.target.target,
				checks: plan.checks,
				points: plan.points.map((point) => point.id),
				requests: needed,
			}),
			resultSummary: `scanner scan #${scanId} confirmed and started`,
			confirmedHash: plan.hash,
		});

		const controller = new AbortController();
		const gate = new PauseGate();
		const done = this.run({ scanId, raw, plan, config, controller, gate });
		this.running.set(scanId, { controller, gate, done });
		return scanId;
	}

	/**
	 * Runs the scan: one baseline, then one probe per step through the shared
	 * sender, with the step's check deciding whether the response is a finding.
	 * @param {object} opts
	 * @param {number} opts.scanId
	 * @param {Buffer} opts.raw
	 * @param {import("./plan.js").ScanPlan} opts.plan
	 * @param {ScanConfig} opts.config
	 * @param {AbortController} opts.controller
	 * @param {PauseGate} opts.gate
	 */
	async run(opts) {
		const { scanId, raw, plan, config, controller, gate } = opts;
		const pointsById = new Map(plan.points.map((point) => [point.id, point]));
		let completed = 0;
		let findings = 0;
		let failures = 0;

		/** @param {Buffer} request @returns {Promise<{ flowId: number, status: number | null, resRaw: Buffer }>} */
		const send = async (request) =>
			sendRaw({
				db: this.db,
				blobStore: this.blobStore,
				raw: request,
				source: "scanner",
				// a redirect to the marker host is the evidence, so following it
				// would destroy the finding
				followRedirects: false,
				timeoutMs: config.timeout_ms,
				signal: controller.signal,
				...(this.hooks !== null ? { hooks: this.hooks } : {}),
			});

		try {
			// baseline: the unmodified request, so a check can tell "this server
			// always answers this way" from "the payload caused it"
			const baselineResult = await send(raw);
			const baselineSplit = splitResponse(baselineResult.resRaw);
			const baseline = {
				status: baselineResult.status,
				head: baselineSplit.head,
				body: baselineSplit.body,
			};
			updateScanJob(this.db, scanId, {
				baselineStatus: baseline.status,
				baselineLen: baseline.body.length,
			});

			await runPool(
				plan.steps,
				async (step) => {
					const point = pointsById.get(step.pointId);
					if (point === undefined) return;
					try {
						const result = await send(renderProbe(raw, point, step.payload));
						const { head, body } = splitResponse(result.resRaw);
						const finding = checkById(step.checkId).detect({
							payload: step.payload,
							status: result.status,
							head,
							body,
							baseline,
						});
						if (finding !== null) {
							const stored = addScanFinding(this.db, {
								jobId: scanId,
								checkId: step.checkId,
								severity: finding.severity,
								title: finding.title,
								point: `${step.pointId} (${point.location}:${point.name})`,
								payload: step.payload,
								flowId: result.flowId,
								evidence: finding.evidence,
							});
							if (stored !== 0) findings += 1;
						}
					} catch (err) {
						if (err instanceof AbortedError) throw err;
						// a probe that never got an answer is not a finding: the
						// sender already recorded the attempt as a flow in error
						failures += 1;
					} finally {
						completed += 1;
						updateScanJob(this.db, scanId, {
							completed,
							findingCount: findings,
						});
						emitScannerEvent({
							event: "progress",
							job_id: scanId,
							completed,
							total: plan.steps.length,
							findings,
						});
					}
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
			updateScanJob(this.db, scanId, {
				state,
				completed,
				findingCount: findings,
				error:
					failures === 0
						? null
						: `${failures} of ${plan.steps.length} probes got no answer`,
			});
			emitScannerEvent({
				event: "finished",
				job_id: scanId,
				state,
				completed,
				total: plan.steps.length,
				findings,
			});
		} catch (err) {
			const aborted = err instanceof AbortedError || controller.signal.aborted;
			const state = aborted ? "cancelled" : "error";
			updateScanJob(this.db, scanId, {
				state,
				completed,
				findingCount: findings,
				error: aborted
					? "cancelled"
					: err instanceof Error
						? err.message
						: String(err),
			});
			emitScannerEvent({
				event: "finished",
				job_id: scanId,
				state,
				completed,
				total: plan.steps.length,
				findings,
			});
		} finally {
			this.running.delete(scanId);
		}
	}

	/**
	 * @param {number} scanId
	 * @returns {import("../../store/repo.js").ScanJobRow | undefined}
	 */
	getJob(scanId) {
		return getScanJob(this.db, scanId);
	}

	/**
	 * @param {{ limit?: number, offset?: number }} [opts]
	 * @returns {import("../../store/repo.js").ScanJobRow[]}
	 */
	listJobs(opts = {}) {
		return listScanJobs(this.db, opts);
	}

	/**
	 * @param {number} scanId
	 * @param {{ limit?: number, offset?: number, severity?: string }} [opts]
	 * @returns {import("../../store/repo.js").ScanFindingRow[]}
	 */
	listFindings(scanId, opts = {}) {
		return listScanFindings(this.db, scanId, opts);
	}

	/**
	 * Cancels a running scan: in-flight probes are aborted at the socket, so
	 * a cancel lands immediately.
	 * @param {number} scanId
	 * @returns {boolean} true when the scan was running
	 */
	cancel(scanId) {
		const running = this.running.get(scanId);
		if (running === undefined) return false;
		running.gate.resume();
		running.controller.abort();
		emitScannerEvent({ event: "finished", job_id: scanId, state: "cancelled" });
		return true;
	}

	/**
	 * Waits for a scan to settle (tests, CLI).
	 * @param {number} scanId
	 * @returns {Promise<void>}
	 */
	async wait(scanId) {
		await this.running.get(scanId)?.done;
	}
}
