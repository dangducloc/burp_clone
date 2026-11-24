// Read-only scanner planning for the chat/agent tools.
//
// This is deliberately not a scan starter. It uses the same evidence-based
// plan the Scanner tab uses, but returns it as model context: target, selected
// insertion points, checks, payloads and the plan hash. Nothing is sent until
// an approved write path (today, one confirmed send_request per probe) runs.

import { ScannerManager } from "../tools/scanner/manager.js";

/** @typedef {import("better-sqlite3").Database} Database */
/** @typedef {{ db: Database, blobStore: import("../store/blobs.js").BlobStore | null }} ToolCtx */

/**
 * Plans evidence-based scanner probes for one recorded request. This is a
 * pure planning operation: no baseline or payload request is sent here.
 * @param {ToolCtx} ctx
 * @param {{
 *   flow_id: number,
 *   checks?: string[],
 *   points?: string[],
 * }} args
 * @returns {string} JSON
 */
export function runGetScanPlan(ctx, args) {
	const scanner = new ScannerManager({
		db: ctx.db,
		blobStore: ctx.blobStore,
	});
	try {
		const { plan } = scanner.planScan({
			flowId: args.flow_id,
			...(args.checks !== undefined ? { checks: args.checks } : {}),
			...(args.points !== undefined ? { points: args.points } : {}),
		});
		return JSON.stringify({
			flow_id: args.flow_id,
			target: plan.target,
			checks: plan.checks,
			points: plan.points.map((point) => ({
				id: point.id,
				location: point.location,
				name: point.name,
				value_present: point.original !== "",
				value_length: point.original.length,
			})),
			steps: plan.steps.map((step) => ({
				seq: step.seq,
				point_id: step.pointId,
				check_id: step.checkId,
				payload: step.payload,
				label: step.label,
			})),
			total: plan.total,
			baseline_requests: plan.baseline,
			hash: plan.hash,
			next_hint:
				"send one step with send_request mode='flow_baseline' mutation={op:'set_point',point_id,value}; the user confirms each request",
		});
	} catch (error) {
		const code = /** @type {any} */ (error)?.code ?? "scan-plan-failed";
		const message = error instanceof Error ? error.message : String(error);
		return JSON.stringify({ error: code, message });
	}
}
