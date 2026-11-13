/**
 * The active scanner's run loop (extracted from manager.js so it stays under
 * the 400-line rule). One baseline request, then one probe per plan step
 * through the shared sender, with the step's check deciding whether the
 * response is a finding. Progress and the final state stream on the scanner
 * bus event.
 */
import { AbortedError, sendRaw } from "../../pipeline/sender.js";
import { emitScannerEvent } from "../../store/bus.js";
import { addScanFinding, updateScanJob } from "../../store/repo.js";
import { splitResponse } from "../intruder/diff.js";
import { runPool } from "../intruder/pool.js";
import { checkById } from "./checks.js";
import { renderProbe } from "./plan.js";

/**
 * @param {object} opts
 * @param {import("better-sqlite3").Database} opts.db
 * @param {import("../../store/blobs.js").BlobStore | null} opts.blobStore
 * @param {import("../../pipeline/hooks.js").HookRegistry | null} opts.hooks
 * @param {number} opts.scanId
 * @param {Buffer} opts.raw
 * @param {import("./plan.js").ScanPlan} opts.plan
 * @param {import("./manager.js").ScanConfig} opts.config
 * @param {AbortController} opts.controller
 * @param {import("../intruder/pool.js").PauseGate} opts.gate
 * @param {() => void} opts.onSettled - release the caller's running handle
 */
export async function runScan(opts) {
	const {
		db,
		blobStore,
		hooks,
		scanId,
		raw,
		plan,
		config,
		controller,
		gate,
		onSettled,
	} = opts;
	const pointsById = new Map(plan.points.map((point) => [point.id, point]));
	let completed = 0;
	let findings = 0;
	let failures = 0;

	/** @param {Buffer} request @returns {Promise<{ flowId: number, status: number | null, resRaw: Buffer }>} */
	const send = async (request) =>
		sendRaw({
			db,
			blobStore,
			raw: request,
			source: "scanner",
			// a redirect to the marker host is the evidence, so following it
			// would destroy the finding
			followRedirects: false,
			timeoutMs: config.timeout_ms,
			signal: controller.signal,
			...(hooks !== null ? { hooks } : {}),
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
		updateScanJob(db, scanId, {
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
						const stored = addScanFinding(db, {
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
					updateScanJob(db, scanId, {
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
		updateScanJob(db, scanId, {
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
		updateScanJob(db, scanId, {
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
		onSettled();
	}
}
