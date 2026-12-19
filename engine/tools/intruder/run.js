// Intruder job run loop (extracted from manager.js so no file crosses the
// 400-line rule): one baseline request, then the worker pool over the shared
// sender, recording every result and emitting live progress. Macros are
// refreshed before EVERY request (Stage 0.7) — a failed refresh records a
// typed error and sends nothing, never a request with a stale token.
import { getFreeze, sendFrozen } from "../../pipeline/kill.js";
import { AbortedError, sendRaw } from "../../pipeline/sender.js";
import { emitIntruderEvent } from "../../store/bus.js";
import {
	addAuditEntry,
	addIntruderResult,
	fillIntruderDiffs,
	updateIntruderJob,
} from "../../store/repo.js";
import {
	baselineDiff,
	compileMatchPattern,
	matchResponse,
	splitResponse,
} from "./diff.js";
import { runPool } from "./pool.js";
import { renderTemplate } from "./template.js";

/**
 * Runs one Intruder job: baseline request, then the pool.
 * @param {object} opts
 * @param {import("better-sqlite3").Database} opts.db
 * @param {import("../../store/blobs.js").BlobStore | null} opts.blobStore
 * @param {import("../../pipeline/hooks.js").HookRegistry | null} opts.hooks
 * @param {number} opts.jobId
 * @param {import("./template.js").ParsedTemplate} opts.parsed
 * @param {import("./plan.js").PlannedRequest[]} opts.planned
 * @param {import("./manager.js").IntruderConfig} opts.config
 * @param {string} opts.matchPattern
 * @param {AbortController} opts.controller
 * @param {import("./pool.js").PauseGate} opts.gate
 * @param {import("../macro/manager.js").MacroManager | null} [opts.macros]
 * @param {() => void} opts.onSettled - release the caller's running handle
 */
export async function runJob(opts) {
	const {
		db,
		blobStore,
		hooks,
		jobId,
		parsed,
		planned,
		config,
		controller,
		gate,
		onSettled,
	} = opts;
	const re = compileMatchPattern(opts.matchPattern);
	const macroIds = config.macro_ids ?? [];
	const macros = opts.macros ?? null;
	/** @type {number | null} */
	let baselineLen = null;
	/** @type {number | null} */
	let baselineStatus = null;
	let completed = 0;
	let matched = 0;
	let macroFailures = 0;

	/**
	 * Refreshes macro tokens for THIS request (Stage 0.7): the macros run
	 * again, the placeholders get fresh values. Returns null when the refresh
	 * failed — the caller records a typed error and sends nothing (never a
	 * request carrying a stale or literal placeholder).
	 * @param {Buffer} raw
	 * @returns {Promise<Buffer | null>}
	 */
	const refreshMacros = async (raw) => {
		if (macroIds.length === 0 || macros === null) return raw;
		try {
			const resolved = await macros.resolve({
				raw,
				macroIds,
				followRedirects: config.follow_redirects ?? false,
				// the macro runs against the same resolved origin as the job
				...(config.scheme !== undefined ? { scheme: config.scheme } : {}),
				...(config.port !== undefined ? { port: config.port } : {}),
			});
			if (resolved.missing.length > 0) {
				recordMacroFailure(
					`missing tokens after refresh: ${resolved.missing.join(", ")}`,
				);
				return null;
			}
			return resolved.raw;
		} catch (err) {
			recordMacroFailure(err instanceof Error ? err.message : String(err));
			return null;
		}
	};

	/** @param {string} detail */
	function recordMacroFailure(detail) {
		macroFailures += 1;
		// audit once per job: the first failed refresh is the signal, the rest
		// are the same broken macro hitting every queued request
		if (macroFailures === 1) {
			addAuditEntry(db, {
				actor: "system",
				action: "intruder-macro-refresh-failed",
				params: JSON.stringify({ jobId, detail: detail.slice(0, 300) }),
				resultSummary: `job #${jobId}: macro refresh failed — requests are not sent with stale tokens`,
			});
		}
	}

	// Stage 1.4: a freeze stops the job instead of burning the queue with
	// refusals — the abort rides the job's existing cancel path, audited once
	let frozenStopped = false;
	/** @returns {boolean} true when the job must stop now */
	function frozenStop() {
		if (!sendFrozen(getFreeze(db), "intruder")) return false;
		if (!frozenStopped) {
			frozenStopped = true;
			addAuditEntry(db, {
				actor: "system",
				action: "intruder-frozen-stopped",
				params: JSON.stringify({ jobId }),
				resultSummary: `job #${jobId}: stopped — engine frozen, nothing further sent`,
			});
			controller.abort();
		}
		return true;
	}

	/** @param {number} seq @param {number} position @param {string} label @param {Buffer} raw */
	const send = async (seq, position, label, raw) => {
		if (frozenStop()) return;
		try {
			const fresh = await refreshMacros(raw);
			if (fresh === null) {
				// typed failure, no silent stale-token send (Stage 0.7)
				addIntruderResult(db, {
					jobId,
					seq,
					position,
					payload: label,
					error: "macro-refresh-failed",
				});
				return;
			}
			const result = await sendRaw({
				db,
				blobStore,
				raw: fresh,
				source: "intruder",
				followRedirects: config.follow_redirects ?? false,
				timeoutMs: config.timeout_ms,
				signal: controller.signal,
				// the target scheme/port the job was started with (Stage 0.2):
				// every rendered request resolves against the same origin
				scheme: config.scheme,
				port: config.port,
				...(hooks !== null ? { hooks } : {}),
			});
			const { body } = splitResponse(result.resRaw);
			const hit = matchResponse(re, result.resRaw);
			addIntruderResult(db, {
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
				updateIntruderJob(db, jobId, {
					baselineStatus,
					baselineLen,
				});
				fillIntruderDiffs(db, jobId, baselineLen);
			}
		} catch (err) {
			if (err instanceof AbortedError) {
				addIntruderResult(db, {
					jobId,
					seq,
					position,
					payload: label,
					error: "aborted",
				});
				throw err;
			}
			addIntruderResult(db, {
				jobId,
				seq,
				position,
				payload: label,
				error: err instanceof Error ? err.message : String(err),
			});
		} finally {
			completed += 1;
			updateIntruderJob(db, jobId, { completed, matched });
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
		// baseline: the unmodified template, so the diff has a reference.
		// A freeze before the baseline skips it too — the job ends `cancelled`
		// (the abort above) instead of erroring on the first refusal.
		if (
			(config.baseline ?? true) &&
			parsed.positions.length > 0 &&
			!frozenStop()
		) {
			const raw = await refreshMacros(renderTemplate(parsed, []));
			if (raw !== null) {
				const result = await sendRaw({
					db,
					blobStore,
					raw,
					source: "intruder",
					followRedirects: config.follow_redirects ?? false,
					timeoutMs: config.timeout_ms,
					signal: controller.signal,
					scheme: config.scheme,
					port: config.port,
					...(hooks !== null ? { hooks } : {}),
				});
				const { body } = splitResponse(result.resRaw);
				baselineLen = body.length;
				baselineStatus = result.status;
				updateIntruderJob(db, jobId, {
					baselineStatus,
					baselineLen,
				});
			}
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
		updateIntruderJob(db, jobId, { state, completed, matched });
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
		updateIntruderJob(db, jobId, {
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
		onSettled();
	}
}
