// Read-only scanner-result context for chat/agent tools.
//
// Planning and per-step execution are separate write gates. These tools let a
// model consume what actually happened: job progress and evidence-backed
// findings. Raw request bytes stay in the database and never enter this output.

import {
	countScanFindings,
	getScanJob,
	listScanFindings,
	listScanJobs,
} from "../store/repo.js";

/** @typedef {import("better-sqlite3").Database} Database */
/** @typedef {{ db: Database, blobStore: import("../store/blobs.js").BlobStore | null }} ToolCtx */

/** @param {number} tsMs */
function iso(tsMs) {
	return new Date(tsMs).toISOString();
}

/**
 * Parses one JSON column defensively; a malformed historical row is still
 * usable context rather than a tool crash.
 * @template T
 * @param {string | null | undefined} value
 * @param {T} fallback
 * @returns {T}
 */
function parseJson(value, fallback) {
	if (value === null || value === undefined) return fallback;
	try {
		return /** @type {T} */ (JSON.parse(value));
	} catch {
		return fallback;
	}
}

/**
 * Compact scan-job summaries. Points lose byte offsets and captured values;
 * the model only needs stable ids to relate findings back to a plan.
 * @param {ToolCtx} ctx
 * @param {{ host?: string, limit?: number, offset?: number }} args
 * @returns {string} JSON
 */
export function runListScanJobs(ctx, args) {
	const limit = Math.min(Math.max(args.limit ?? 10, 1), 20);
	const offset = Math.max(args.offset ?? 0, 0);
	const rows = listScanJobs(ctx.db, { limit, offset }).filter(
		(job) => args.host === undefined || job.host === args.host,
	);
	return JSON.stringify(
		rows.map((job) => {
			const points = parseJson(job.points, /** @type {any[]} */ ([])).map(
				(point) => {
					const row = /** @type {any} */ (point);
					return {
						id: typeof row?.id === "string" ? row.id : String(row ?? ""),
						location: typeof row?.location === "string" ? row.location : "",
						name: typeof row?.name === "string" ? row.name : "",
					};
				},
			);
			const config = /** @type {Record<string, unknown>} */ (
				parseJson(job.config, {})
			);
			const maxRequests = /** @type {any} */ (config).max_requests;
			return {
				id: job.id,
				ts: iso(job.ts_ms),
				state: job.state,
				flow_id: job.flow_id,
				target: `${job.scheme}://${job.host}:${job.port}${job.target}`,
				checks: parseJson(job.checks, /** @type {string[]} */ ([])),
				points,
				completed: job.completed,
				total: job.total,
				finding_count: job.finding_count,
				baseline_status: job.baseline_status,
				baseline_len: job.baseline_len,
				max_requests: typeof maxRequests === "number" ? maxRequests : null,
				plan_hash: job.plan_hash,
				error: job.error,
			};
		}),
	);
}

/**
 * Evidence-backed findings for one scan. Evidence is already bounded by the
 * scanner, but the tool output cap is explicit so one noisy finding cannot
 * consume the model's whole budget.
 * @param {ToolCtx} ctx
 * @param {{
 *   scan_id: number,
 *   severity?: "low" | "medium" | "high",
 *   limit?: number,
 *   offset?: number,
 * }} args
 * @returns {string} JSON
 */
export function runGetScanFindings(ctx, args) {
	const scanId = Number(args.scan_id);
	const job = getScanJob(ctx.db, scanId);
	if (job === undefined || Number.isNaN(scanId)) {
		return JSON.stringify({ error: `no scan job ${args.scan_id}` });
	}
	const limit = Math.min(Math.max(args.limit ?? 20, 1), 50);
	const offset = Math.max(args.offset ?? 0, 0);
	const rows = listScanFindings(ctx.db, scanId, {
		...(args.severity !== undefined ? { severity: args.severity } : {}),
		limit,
		offset,
	}).map((finding) => ({
		id: finding.id,
		ts: iso(finding.ts_ms),
		check_id: finding.check_id,
		severity: finding.severity,
		title: finding.title,
		point: finding.point,
		payload: finding.payload,
		flow_id: finding.flow_id,
		evidence: finding.evidence.slice(0, 1024),
		evidence_truncated: finding.evidence.length > 1024,
	}));
	return JSON.stringify({
		scan_id: scanId,
		state: job.state,
		completed: job.completed,
		total: job.total,
		findings: rows,
		total_findings: countScanFindings(ctx.db, scanId, {
			...(args.severity !== undefined ? { severity: args.severity } : {}),
		}),
	});
}
