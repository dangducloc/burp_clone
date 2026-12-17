// Case Files use cases shared by REST and MCP. Retests always use sendRaw, so
// scope, hooks, recording, execution budgets and audit stay engine-owned.

import { flowMessage } from "../api/rest_serialize.js";
import { sendRaw } from "../pipeline/sender.js";
import { addAuditEntry, getFlow } from "../store/repo.js";
import { compareMessages } from "../tools/comparer.js";
import {
	addFlowRelation,
	attachEvidenceLink,
	createInvestigation,
	evidenceExists,
	getInvestigation,
	getInvestigationBundle,
	updateInvestigation,
} from "./repo.js";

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
	return getInvestigationBundle(db, id);
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {number} id
 * @param {Record<string, unknown>} patch
 */
export function updateCase(db, id, patch) {
	const current = getInvestigation(db, id);
	if (current === undefined) throw new Error("case not found");
	const updated = updateInvestigation(db, id, patch);
	audit(
		db,
		"case-update",
		{ case_id: id, fields: Object.keys(patch) },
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
 * Sends an explicit retest, links the resulting flow and records the
 * operator's verdict. No request is replayed implicitly.
 * @param {import("better-sqlite3").Database} db
 * @param {import("../store/blobs.js").BlobStore | null} blobStore
 * @param {{ caseId: number, baselineFlowId: number, raw: Buffer, scheme?: "http" | "https", port?: number, verdict?: string, source?: "repeater" | "agent", actor?: string, hooks?: import("../pipeline/hooks.js").HookRegistry }} input
 */
export async function recordCaseRetest(db, blobStore, input) {
	requireCase(db, input.caseId);
	const baseline = getFlow(db, input.baselineFlowId);
	if (baseline === undefined) throw new Error("baseline flow not found");
	const result = await sendRaw({
		db,
		blobStore,
		raw: input.raw,
		source: input.source ?? "repeater",
		scheme: input.scheme ?? (baseline.scheme === "https" ? "https" : "http"),
		port: input.port ?? baseline.port,
		...(input.hooks === undefined ? {} : { hooks: input.hooks }),
	});
	const baselineResponse =
		flowMessage(db, blobStore, input.baselineFlowId, "res") ?? Buffer.alloc(0);
	const comparison = compareMessages(baselineResponse, result.resRaw).summary;
	attachEvidenceLink(db, {
		investigationId: input.caseId,
		kind: "flow",
		evidenceId: result.flowId,
		role: "retest",
		note: input.verdict ?? "inconclusive",
	});
	addFlowRelation(db, {
		investigationId: input.caseId,
		fromFlowId: result.flowId,
		toFlowId: input.baselineFlowId,
		kind: "retest_of",
	});
	const verdict = input.verdict ?? "inconclusive";
	advanceCase(db, input.caseId, verdict === "fixed" ? "fixed" : "retested");
	updateInvestigation(db, input.caseId, { verdict });
	audit(
		db,
		"case-retest",
		{
			case_id: input.caseId,
			baseline_flow_id: input.baselineFlowId,
			retest_flow_id: result.flowId,
			verdict,
		},
		input.actor ?? "user",
	);
	return {
		flow_id: result.flowId,
		status: result.status,
		res_b64: result.resRaw.toString("base64"),
		comparison,
		case: requireCase(db, input.caseId),
	};
}
