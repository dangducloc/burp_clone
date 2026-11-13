// Intruder job run loop (extracted from manager.js so no file crosses the
// 400-line rule): one baseline request, then the worker pool over the shared
// sender, recording every result and emitting live progress.
import { AbortedError, sendRaw } from "../../pipeline/sender.js";
import { emitIntruderEvent } from "../../store/bus.js";
import {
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
				db,
				blobStore,
				raw,
				source: "intruder",
				followRedirects: config.follow_redirects ?? false,
				timeoutMs: config.timeout_ms,
				signal: controller.signal,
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
		// baseline: the unmodified template, so the diff has a reference
		if ((config.baseline ?? true) && parsed.positions.length > 0) {
			const raw = renderTemplate(parsed, []);
			const result = await sendRaw({
				db,
				blobStore,
				raw,
				source: "intruder",
				followRedirects: config.follow_redirects ?? false,
				timeoutMs: config.timeout_ms,
				signal: controller.signal,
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
