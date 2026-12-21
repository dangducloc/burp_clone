// Case Files use cases shared by REST and MCP. Retests always use sendRaw, so
// scope, hooks, recording, execution budgets and audit stay engine-owned.

import { flowMessage } from "../api/rest_serialize.js";
import { addAuditEntry, getFlow } from "../store/repo.js";
import { compareMessages } from "../tools/comparer.js";
import { parkRepeaterPoc } from "../tools/repeater.js";
import { materializePoc } from "./poc_v1.js";
import {
	addFlowRelation,
	attachEvidenceLink,
	createInvestigation,
	evidenceExists,
	getInvestigation,
	getInvestigationBundle,
	updateInvestigation,
} from "./repo.js";
import { runRepetitions } from "./reproduce.js";
import { getCaseVerdict, mapLegacyVerdict, recordVerdict } from "./verdict.js";

/** @template T @param {T | undefined} value @param {string} message */
function require(value, message) {
	if (value === undefined || value === null) throw new Error(message);
	return value;
}

/** @param {import("better-sqlite3").Database} db @param {number} id */
function requireCase(db, id) {
	return require(getInvestigationBundle(db, id), "case not found");
}

/** @param {import("better-sqlite3").Database} db @param {string} action @param {Record<string, unknown>} params @param {string} actor */
function audit(db, action, params, actor) {
	addAuditEntry(db, {
		actor: /** @type {"user" | "agent" | "system"} */ (actor),
		action,
		params: JSON.stringify(params),
		resultSummary: action,
	});
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {{ title: string, summary?: string, severity?: string, notes?: string, remediation?: string, baselineFlowId?: number, actor?: string }} input
 */
export function createCase(db, input) {
	const id = createInvestigation(db, input);
	if (input.baselineFlowId !== undefined) {
		attachCaseEvidence(db, {
			caseId: id,
			kind: "flow",
			evidenceId: input.baselineFlowId,
			role: "baseline",
			actor: input.actor,
		});
	}
	audit(
		db,
		"case-create",
		{ case_id: id, title: input.title },
		input.actor ?? "user",
	);
	return requireCase(db, id);
}

/** @param {import("better-sqlite3").Database} db @param {number} id */
export function getCase(db, id) {
	const bundle = getInvestigationBundle(db, id);
	if (bundle === undefined) return undefined;
	// Stage 2.1: the bundle carries the current conclusion with provenance
	// (null when no verdict is recorded; legacy values are labelled).
	return { ...bundle, verdict: getCaseVerdict(db, id) ?? null };
}

/**
 * Manual case mutations. A `verdict` in the patch never touches conclusion
 * state directly — it routes through the verdict service as an operator
 * override (reason required for confirmed/fixed, audited, never rule-derived).
 * @param {import("better-sqlite3").Database} db
 * @param {number} id
 * @param {Record<string, unknown>} patch
 */
export function updateCase(db, id, patch) {
	const current = getInvestigation(db, id);
	if (current === undefined) throw new Error("case not found");
	const { verdict, reason, ...rest } = patch;
	if (verdict !== undefined) {
		recordVerdict(db, {
			caseId: id,
			verdict: mapLegacyVerdict(String(verdict)),
			source: "operator",
			reason: String(reason ?? ""),
			actor: String(patch.actor ?? "user"),
		});
	}
	const fields = Object.keys(rest);
	const updated =
		fields.length === 0
			? getInvestigation(db, id)
			: updateInvestigation(db, id, rest);
	audit(
		db,
		"case-update",
		{
			case_id: id,
			fields,
			...(verdict === undefined
				? {}
				: { verdict_override: mapLegacyVerdict(String(verdict)) }),
		},
		String(patch.actor ?? "user"),
	);
	return updated;
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {{ caseId: number, kind: string, evidenceId: number, role: string, note?: string, actor?: string }} input
 */
export function attachCaseEvidence(db, input) {
	if (getInvestigation(db, input.caseId) === undefined)
		throw new Error("case not found");
	if (!["baseline", "proof", "retest"].includes(input.role))
		throw new Error("invalid evidence role");
	if (!evidenceExists(db, input.kind, input.evidenceId)) {
		throw new Error(`evidence not found: ${input.kind}#${input.evidenceId}`);
	}
	const id = attachEvidenceLink(db, {
		investigationId: input.caseId,
		kind: input.kind,
		evidenceId: input.evidenceId,
		role: input.role,
		note: input.note,
	});
	audit(
		db,
		"case-evidence-attach",
		{
			case_id: input.caseId,
			evidence_link_id: id,
			kind: input.kind,
			evidence_id: input.evidenceId,
			role: input.role,
		},
		input.actor ?? "user",
	);
	return requireCase(db, input.caseId);
}

/**
 * Moves through the documented lifecycle instead of jumping directly from
 * draft/reopened to fixed.
 * @param {import("better-sqlite3").Database} db
 * @param {number} id
 * @param {"retested" | "fixed"} target
 */
function advanceCase(db, id, target) {
	const current = getInvestigation(db, id);
	if (current === undefined) throw new Error("case not found");
	let status = String(current.status);
	if (status === "fixed" && target === "retested") {
		updateInvestigation(db, id, { status: "reopened" });
		status = "reopened";
	}
	for (let guard = 0; status !== target && guard < 4; guard++) {
		const next =
			status === "draft"
				? "confirmed"
				: status === "confirmed" || status === "reopened"
					? "retested"
					: status === "retested" && target === "fixed"
						? "fixed"
						: null;
		if (next === null)
			throw new Error(`invalid case status transition ${status} -> ${target}`);
		updateInvestigation(db, id, { status: next });
		status = next;
	}
	if (status !== target)
		throw new Error("case status transition did not settle");
}

/**
 * Sends an explicit retest (optionally N repetitions — each an explicit send,
 * never auto-retried), links every resulting flow and routes the reported
 * outcome through the verdict service. A `flaky` reproduction outcome blocks
 * a claimed confirmation: the engine records an inconclusive verdict with the
 * refusal reason instead of the claim (Stage 2.4/2.5).
 * @param {import("better-sqlite3").Database} db
 * @param {import("../store/blobs.js").BlobStore | null} blobStore
 * @param {{ caseId: number, baselineFlowId: number, raw: Buffer, scheme?: "http" | "https", port?: number, verdict?: string, repetitions?: number, source?: "repeater" | "agent", actor?: string, hooks?: import("../pipeline/hooks.js").HookRegistry }} input
 */
export async function recordCaseRetest(db, blobStore, input) {
	requireCase(db, input.caseId);
	const baseline = getFlow(db, input.baselineFlowId);
	if (baseline === undefined) throw new Error("baseline flow not found");
	const baselineResponse =
		flowMessage(db, blobStore, input.baselineFlowId, "res") ?? Buffer.alloc(0);
	const reproduction = await runRepetitions(db, blobStore, {
		raw: input.raw,
		scheme: input.scheme ?? (baseline.scheme === "https" ? "https" : "http"),
		port: input.port ?? baseline.port,
		repetitions: input.repetitions ?? 1,
		source: input.source ?? "repeater",
		...(input.hooks === undefined ? {} : { hooks: input.hooks }),
	});
	const runs = reproduction.runs;
	const last =
		/** @type {{ flowId: number, status: unknown, resRaw: Buffer }} */ (
			runs[runs.length - 1]
		);
	for (const [index, run] of runs.entries()) {
		attachEvidenceLink(db, {
			investigationId: input.caseId,
			kind: "flow",
			evidenceId: run.flowId,
			role: "retest",
			note:
				runs.length === 1
					? (input.verdict ?? "inconclusive")
					: `repetition ${index + 1}/${runs.length}: ${input.verdict ?? "inconclusive"}`,
		});
		addFlowRelation(db, {
			investigationId: input.caseId,
			fromFlowId: run.flowId,
			toFlowId: input.baselineFlowId,
			kind: "retest_of",
		});
	}
	const comparison = compareMessages(baselineResponse, last.resRaw).summary;
	const actor = input.actor ?? "user";
	/** @type {Record<string, unknown> | undefined} */
	let verdictRecord;
	if (input.verdict !== undefined) {
		const mapped = mapLegacyVerdict(input.verdict);
		if (
			reproduction.outcome === "flaky" &&
			(mapped === "confirmed" || mapped === "fixed")
		) {
			// flaky is an execution outcome that blocks confirmation (I-26):
			// the claim is refused and recorded as an inconclusive verdict.
			verdictRecord = recordVerdict(db, {
				caseId: input.caseId,
				verdict: "inconclusive",
				source: "operator",
				reason: `flaky: repetitions disagree — the claimed outcome "${input.verdict}" is refused by the engine`,
				actor,
			});
		} else {
			verdictRecord = recordVerdict(db, {
				caseId: input.caseId,
				verdict: mapped,
				source: "operator",
				reason: `retest outcome "${input.verdict}" reported by ${actor}`,
				actor,
			});
		}
	}
	const concludedFixed =
		String(verdictRecord?.verdict ?? "") === "fixed" ||
		(input.verdict !== undefined &&
			mapLegacyVerdict(input.verdict) === "fixed" &&
			reproduction.outcome === "stable");
	advanceCase(db, input.caseId, concludedFixed ? "fixed" : "retested");
	audit(
		db,
		"case-retest",
		{
			case_id: input.caseId,
			baseline_flow_id: input.baselineFlowId,
			retest_flow_ids: runs.map((run) => run.flowId),
			verdict: input.verdict ?? "inconclusive",
			outcome: reproduction.outcome,
		},
		actor,
	);
	return {
		flow_id: last.flowId,
		status: last.status,
		res_b64: last.resRaw.toString("base64"),
		comparison,
		repetitions: runs.length,
		outcome: reproduction.outcome,
		...(verdictRecord === undefined ? {} : { verdict_record: verdictRecord }),
		case: requireCase(db, input.caseId),
	};
}

/**
 * POC v1 hand-off (Stage 2.3): materializes the template engine-side (role
 * values resolve sender-adjacent, derived values re-extract from the named
 * control response) and parks the raw bytes for the trusted UI Repeater.
 * Nothing is sent; the parked artifact is the existing raw local
 * `repeater_poc`, not egress.
 * @param {import("better-sqlite3").Database} db
 * @param {import("../store/blobs.js").BlobStore | null} blobStore
 * @param {number} pocId
 * @param {{ actor?: string }} [opts]
 */
export function materializePocToRepeater(db, blobStore, pocId, opts = {}) {
	const materialized = materializePoc(db, blobStore, pocId);
	const parked = parkRepeaterPoc({
		db,
		blobStore,
		poc: {
			raw: materialized.raw,
			notes: `materialized from POC template #${pocId}`,
		},
	});
	addAuditEntry(db, {
		actor: /** @type {"user" | "agent" | "system"} */ (opts.actor ?? "user"),
		action: "poc-to-repeater",
		params: JSON.stringify({
			poc_template_id: pocId,
			repeater_poc_id: parked.id,
			role: materialized.role,
			derived: Object.keys(materialized.tokens),
		}),
		resultSummary: "poc-to-repeater",
	});
	return { ...parked, sent: false };
}
