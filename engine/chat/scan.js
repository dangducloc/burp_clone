// Read-only scanner planning for the chat/agent tools.
//
// This is deliberately not a scan starter. It uses the same evidence-based
// plan the Scanner tab uses, but returns it as model context: target, selected
// insertion points, checks, payloads and the plan hash. Nothing is sent until
// an approved write path (today, one confirmed send_request per probe) runs.

import { ScannerManager } from "../tools/scanner/manager.js";
import { renderProbe } from "../tools/scanner/plan.js";
import { baselineRequest } from "./baseline.js";

/** @typedef {import("better-sqlite3").Database} Database */
/** @typedef {{ db: Database, blobStore: import("../store/blobs.js").BlobStore | null }} ToolCtx */
/** @typedef {{ code: string, message: string }} WriteRefusal */

/** @type {Map<string, { flowId: number, checks?: string[], points?: string[] }>} */
const PLAN_SELECTIONS = new Map();
const MAX_PLAN_SELECTIONS = 32;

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
		if (PLAN_SELECTIONS.size >= MAX_PLAN_SELECTIONS) {
			const oldest = PLAN_SELECTIONS.keys().next().value;
			if (oldest !== undefined) PLAN_SELECTIONS.delete(oldest);
		}
		PLAN_SELECTIONS.set(plan.hash, {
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
				"send one exact step with send_request mode='flow_baseline' mutation={op:'set_plan_step',plan_hash,seq}; the user confirms each request",
		});
	} catch (error) {
		const code = /** @type {any} */ (error)?.code ?? "scan-plan-failed";
		const message = error instanceof Error ? error.message : String(error);
		return JSON.stringify({ error: code, message });
	}
}

/**
 * Materializes one exact scanner-plan step. The plan must still hash to the
 * value returned by get_scan_plan, and the model cannot substitute a payload.
 * @param {ToolCtx} ctx
 * @param {{ flow_id: number, plan_hash: string, seq: number }} args
 * @returns {{ raw: Buffer, scheme: "http" | "https", port: number, sourceFlowId: number } | WriteRefusal}
 */
export function resolvePlanStep(ctx, args) {
	const selection = PLAN_SELECTIONS.get(args.plan_hash);
	if (selection === undefined || selection.flowId !== args.flow_id) {
		return {
			code: "scan-plan-not-cached",
			message: "call get_scan_plan again to refresh this plan",
		};
	}
	const scanner = new ScannerManager({
		db: ctx.db,
		blobStore: ctx.blobStore,
	});
	let plan;
	try {
		const result = scanner.planScan({
			flowId: args.flow_id,
			...(selection.checks !== undefined ? { checks: selection.checks } : {}),
			...(selection.points !== undefined ? { points: selection.points } : {}),
		});
		plan = result.plan;
	} catch (error) {
		return {
			code: /** @type {any} */ (error)?.code ?? "scan-plan-failed",
			message: error instanceof Error ? error.message : String(error),
		};
	}
	if (plan.hash !== args.plan_hash) {
		return {
			code: "scan-plan-changed",
			message: "the baseline no longer hashes to the planned scan",
		};
	}
	const step = plan.steps.find((candidate) => candidate.seq === args.seq);
	if (step === undefined) {
		return { code: "scan-step-not-found", message: `no step ${args.seq}` };
	}
	const baseline = baselineRequest(ctx, args.flow_id);
	if ("code" in baseline) return baseline;
	const point = plan.points.find((candidate) => candidate.id === step.pointId);
	if (point === undefined) {
		return {
			code: "scan-point-not-found",
			message: `no point ${step.pointId}`,
		};
	}
	return {
		raw: renderProbe(baseline.raw, point, step.payload),
		scheme: plan.target.scheme,
		port: plan.target.port,
		sourceFlowId: baseline.flow.id,
	};
}
