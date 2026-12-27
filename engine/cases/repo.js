// Case Files persistence. Polymorphic evidence is checked here because SQLite
// cannot express one foreign key across six evidence tables.

import { extensionRunMetadata } from "../extension/runs.js";

export const CASE_SEVERITIES = ["info", "low", "medium", "high", "critical"];
export const CASE_STATUSES = [
	"draft",
	"confirmed",
	"retested",
	"fixed",
	"reopened",
];
export const EVIDENCE_KINDS = [
	"flow",
	"oast_interaction",
	"dom_sink_event",
	"passive_finding",
	"repeater_poc",
	"extension_run",
];
export const EVIDENCE_ROLES = ["baseline", "proof", "retest"];

const STATUS_TRANSITIONS = {
	draft: ["confirmed"],
	confirmed: ["retested"],
	retested: ["fixed", "reopened"],
	fixed: ["reopened"],
	reopened: ["retested"],
};

/**
 * @param {import("better-sqlite3").Database} db
 * @param {{ title: string, summary?: string, severity?: string, notes?: string, remediation?: string }} input
 */
export function createInvestigation(db, input) {
	const now = Date.now();
	const info = db
		.prepare(
			`INSERT INTO investigation (title, summary, severity, notes, remediation, created_ms, updated_ms)
			 VALUES (@title, @summary, @severity, @notes, @remediation, @now, @now)`,
		)
		.run({
			title: input.title,
			summary: input.summary ?? "",
			severity: input.severity ?? "medium",
			notes: input.notes ?? "",
			remediation: input.remediation ?? "",
			now,
		});
	return Number(info.lastInsertRowid);
}

/** @param {import("better-sqlite3").Database} db @param {number} id */
export function getInvestigation(db, id) {
	return /** @type {Record<string, unknown> | undefined} */ (
		db.prepare("SELECT * FROM investigation WHERE id = ?").get(id)
	);
}

/** @param {import("better-sqlite3").Database} db */
export function listInvestigations(db, limit = 200) {
	return /** @type {Record<string, unknown>[]} */ (
		db
			.prepare(
				"SELECT * FROM investigation ORDER BY updated_ms DESC, id DESC LIMIT ?",
			)
			.all(limit)
	);
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {number} id
 * @param {Record<string, unknown>} patch
 */
export function updateInvestigation(db, id, patch) {
	const current = getInvestigation(db, id);
	if (current === undefined) return undefined;
	const nextStatus = patch.status ?? current.status;
	if (
		typeof nextStatus === "string" &&
		nextStatus !== current.status &&
		!STATUS_TRANSITIONS[
			/** @type {keyof typeof STATUS_TRANSITIONS} */ (current.status)
		]?.includes(nextStatus)
	) {
		throw new Error(
			`invalid case status transition ${current.status} -> ${nextStatus}`,
		);
	}
	// `verdict` is deliberately NOT patchable here: conclusion state is
	// written only by the verdict service (engine/cases/verdict.js).
	const allowed = [
		"title",
		"summary",
		"severity",
		"status",
		"notes",
		"remediation",
	];
	/** @type {Record<string, unknown>} */
	const values = { id, updatedMs: Date.now() };
	const sets = [];
	for (const key of allowed) {
		if (patch[key] !== undefined) {
			sets.push(`${key} = @${key}`);
			values[key] = patch[key];
		}
	}
	sets.push("updated_ms = @updatedMs");
	db.prepare(`UPDATE investigation SET ${sets.join(", ")} WHERE id = @id`).run(
		values,
	);
	return getInvestigation(db, id);
}

/**
 * Compatibility write for the verdict service ONLY: mirrors the current
 * structured verdict into the legacy free-text column and the current pointer.
 * No other code path may write conclusion state (Stage 2.1).
 * @param {import("better-sqlite3").Database} db
 * @param {number} id
 * @param {{ verdict: string, currentVerdictId: number, updatedMs: number }} columns
 */
export function setInvestigationVerdictColumns(db, id, columns) {
	db.prepare(
		`UPDATE investigation
		 SET verdict = @verdict, current_verdict_id = @currentVerdictId, updated_ms = @updatedMs
		 WHERE id = @id`,
	).run({
		id,
		verdict: columns.verdict,
		currentVerdictId: columns.currentVerdictId,
		updatedMs: columns.updatedMs,
	});
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {string} kind
 * @param {number} id
 */
export function evidenceExists(db, kind, id) {
	if (!EVIDENCE_KINDS.includes(kind)) return false;
	const table = kind === "flow" ? "flow" : kind;
	return (
		db.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).get(id) !== undefined
	);
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {{ investigationId: number, kind: string, evidenceId: number, role: string, note?: string }} input
 */
export function attachEvidenceLink(db, input) {
	const info = db
		.prepare(
			`INSERT INTO evidence_link (investigation_id, kind, evidence_id, role, note, created_ms)
			 VALUES (@investigationId, @kind, @evidenceId, @role, @note, @createdMs)`,
		)
		.run({
			investigationId: input.investigationId,
			kind: input.kind,
			evidenceId: input.evidenceId,
			role: input.role,
			note: input.note ?? "",
			createdMs: Date.now(),
		});
	return Number(info.lastInsertRowid);
}

/** @param {import("better-sqlite3").Database} db @param {number} investigationId */
export function listEvidenceLinks(db, investigationId) {
	return /** @type {Record<string, unknown>[]} */ (
		db
			.prepare(
				"SELECT * FROM evidence_link WHERE investigation_id = ? ORDER BY created_ms, id",
			)
			.all(investigationId)
	);
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {{ investigationId: number, fromFlowId: number, toFlowId: number, kind: string }} input
 */
export function addFlowRelation(db, input) {
	const info = db
		.prepare(
			`INSERT INTO flow_relation (investigation_id, from_flow_id, to_flow_id, kind, created_ms)
			 VALUES (@investigationId, @fromFlowId, @toFlowId, @kind, @createdMs)`,
		)
		.run({
			investigationId: input.investigationId,
			fromFlowId: input.fromFlowId,
			toFlowId: input.toFlowId,
			kind: input.kind,
			createdMs: Date.now(),
		});
	return Number(info.lastInsertRowid);
}

/** @param {import("better-sqlite3").Database} db @param {number} investigationId */
export function listFlowRelations(db, investigationId) {
	return /** @type {Record<string, unknown>[]} */ (
		db
			.prepare(
				"SELECT * FROM flow_relation WHERE investigation_id = ? ORDER BY created_ms, id",
			)
			.all(investigationId)
	);
}

/**
 * Loads a metadata-only evidence object. Raw bodies, headers, cookies and DOM
 * values deliberately stay out of the case timeline and report.
 * @param {import("better-sqlite3").Database} db
 * @param {string} kind
 * @param {number} id
 */
export function loadEvidenceMetadata(db, kind, id) {
	if (kind === "flow") {
		return db
			.prepare(
				`SELECT id, ts_ms, source, state, fidelity, scheme, host, port, method, target,
				 status, parent_flow_id, req_body_len, res_body_len, req_body_truncated,
				 res_body_truncated FROM flow WHERE id = ?`,
			)
			.get(id);
	}
	if (kind === "oast_interaction") {
		return db
			.prepare(
				`SELECT id, token_id, token, ts_ms, remote_addr, method, path, host_header,
				 body_len, truncated FROM oast_interaction WHERE id = ?`,
			)
			.get(id);
	}
	if (kind === "dom_sink_event") {
		return db
			.prepare(
				"SELECT id, ts_ms, sink, target, page_url, flow_id FROM dom_sink_event WHERE id = ?",
			)
			.get(id);
	}
	if (kind === "passive_finding") {
		return db
			.prepare(
				"SELECT id, flow_id, ts_ms, check_id, severity, title FROM passive_finding WHERE id = ?",
			)
			.get(id);
	}
	if (kind === "repeater_poc") {
		return db
			.prepare(
				"SELECT id, ts_ms, name, scheme, port, host, target, method, claimed_at FROM repeater_poc WHERE id = ?",
			)
			.get(id);
	}
	if (kind === "extension_run") {
		// the run record IS the summary: identity + outcome + redacted keys
		return extensionRunMetadata(db, Number(id));
	}
	return undefined;
}

/**
 * @typedef {Object} CaseBundle
 * @property {Record<string, any>} investigation
 * @property {Array<Record<string, any>>} evidence
 * @property {Array<Record<string, any>>} relations
 */

/** @param {import("better-sqlite3").Database} db @param {number} id @returns {CaseBundle | undefined} */
export function getInvestigationBundle(db, id) {
	const investigation = getInvestigation(db, id);
	if (investigation === undefined) return undefined;
	const evidence = listEvidenceLinks(db, id).map((link) => ({
		...link,
		evidence:
			loadEvidenceMetadata(db, String(link.kind), Number(link.evidence_id)) ??
			null,
	}));
	return {
		investigation,
		evidence,
		relations: listFlowRelations(db, id),
	};
}
