// Stage 2.1 — the verdict service is the ONLY writer of conclusion state.
// Every mutation path (PATCH /v1/cases/:id, UI edit, record_retest verdict
// input) routes through here: rule-derived verdicts carry a rule id+version,
// manual changes are recorded verdict_source=operator with a reason and are
// never labelled rule-derived. The legacy free-text investigation.verdict
// column is a compatibility field written only by this service; legacy values
// are surfaced as unverified/legacy and never become confirmed/fixed.
import { addAuditEntry, getInvestigation } from "../store/repo.js";
import { setInvestigationVerdictColumns } from "./repo.js";

export const VERDICTS = [
	"draft",
	"confirmed",
	"inconclusive",
	"fixed",
	"changed",
];
export const VERDICT_SOURCES = ["rule", "operator"];

/** Verdicts that must never be claimed without rule success or a reasoned operator override. */
const CLAIMED_VERDICTS = ["confirmed", "fixed"];

/**
 * Legacy retest/verdict strings (engine/api/case_schemas.js VERDICT) mapped
 * into the current model. "vulnerable" was an unverified retest outcome — it
 * becomes a draft conclusion pending rule confirmation, never a claim.
 * @param {string} legacy
 */
export function mapLegacyVerdict(legacy) {
	if (legacy === "fixed") return "fixed";
	if (legacy === "vulnerable") return "draft";
	if (legacy === "inconclusive") return "inconclusive";
	if (VERDICTS.includes(legacy)) return legacy;
	return "inconclusive";
}

/** @param {import("better-sqlite3").Database} db @param {number} id */
function getVerdictRow(db, id) {
	return /** @type {Record<string, unknown> | undefined} */ (
		db.prepare("SELECT * FROM case_verdict WHERE id = ?").get(id)
	);
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {{ caseId: number, verdict: string, source: "rule" | "operator", reason?: string,
 *   ruleId?: string | null, ruleVersion?: number | null, verifiedBy?: string,
 *   environmentFingerprint?: string, planRef?: string, runRef?: string,
 *   inputs?: Record<string, unknown>, actor?: string }} input
 */
export function recordVerdict(db, input) {
	if (getInvestigation(db, input.caseId) === undefined)
		throw new Error("case not found");
	if (!VERDICTS.includes(input.verdict))
		throw new Error(`invalid verdict: ${input.verdict}`);
	const source = input.source;
	if (source !== "rule" && source !== "operator")
		throw new Error(`invalid verdict source: ${String(source)}`);
	const reason = String(input.reason ?? "").trim();
	/** @type {string | null} */
	let ruleId = null;
	/** @type {number | null} */
	let ruleVersion = null;
	if (source === "rule") {
		ruleId = input.ruleId ?? null;
		ruleVersion = input.ruleVersion ?? null;
		if (typeof ruleId !== "string" || ruleId.length === 0)
			throw new Error("rule verdict requires a rule id");
		if (!Number.isInteger(ruleVersion) || (ruleVersion ?? 0) < 1)
			throw new Error("rule verdict requires a rule version");
		if (reason === "") throw new Error("rule verdict requires a reason");
	} else {
		if (input.ruleId !== undefined || input.ruleVersion !== undefined)
			throw new Error("operator verdict cannot carry rule identity");
		if (CLAIMED_VERDICTS.includes(input.verdict) && reason === "")
			throw new Error("operator override requires a reason");
	}
	const now = Date.now();
	const inputsJson =
		input.inputs === undefined ? "" : JSON.stringify(input.inputs);
	const verdictId = db.transaction(() => {
		const info = db
			.prepare(
				`INSERT INTO case_verdict (investigation_id, verdict, verdict_source, rule_id, rule_version,
				 verdict_reason, verified_by, environment_fingerprint, plan_ref, run_ref, inputs_json, verdict_ms)
				 VALUES (@investigationId, @verdict, @verdictSource, @ruleId, @ruleVersion, @verdictReason,
				 @verifiedBy, @environmentFingerprint, @planRef, @runRef, @inputsJson, @verdictMs)`,
			)
			.run({
				investigationId: input.caseId,
				verdict: input.verdict,
				verdictSource: source,
				ruleId,
				ruleVersion,
				verdictReason: reason,
				verifiedBy:
					input.verifiedBy ??
					(source === "rule"
						? `${ruleId}@${ruleVersion}`
						: String(input.actor ?? "user")),
				environmentFingerprint: input.environmentFingerprint ?? "",
				planRef: input.planRef ?? "",
				runRef: input.runRef ?? "",
				inputsJson,
				verdictMs: now,
			});
		const id = Number(info.lastInsertRowid);
		setInvestigationVerdictColumns(db, input.caseId, {
			verdict: input.verdict,
			currentVerdictId: id,
			updatedMs: now,
		});
		return id;
	})();
	addAuditEntry(db, {
		actor: /** @type {"user" | "agent" | "system"} */ (
			input.actor ?? (source === "rule" ? "system" : "user")
		),
		action: "case-verdict",
		params: JSON.stringify({
			case_id: input.caseId,
			verdict: input.verdict,
			verdict_source: source,
			rule_id: ruleId,
			rule_version: ruleVersion,
			reason: reason === "" ? undefined : reason,
		}),
		resultSummary: `case-verdict ${input.verdict} (${source})`,
	});
	const row = getVerdictRow(db, verdictId);
	if (row === undefined) throw new Error("verdict row disappeared");
	return row;
}

/**
 * Operator override: a manual conclusion. Recorded verdict_source=operator
 * with a mandatory reason for claimed verdicts, audited, never rule-derived.
 * @param {import("better-sqlite3").Database} db
 * @param {{ caseId: number, verdict: string, reason: string, actor?: string }} input
 */
export function setOperatorVerdict(db, input) {
	return recordVerdict(db, {
		caseId: input.caseId,
		verdict: mapLegacyVerdict(input.verdict),
		source: "operator",
		reason: input.reason,
		actor: input.actor ?? "user",
	});
}

/**
 * Current conclusion for a case. Falls back to the legacy free-text column
 * (labelled legacy/unverified) when no structured verdict exists yet.
 * @param {import("better-sqlite3").Database} db
 * @param {number} caseId
 * @returns {Record<string, unknown> | null | undefined}
 */
export function getCaseVerdict(db, caseId) {
	const investigation = getInvestigation(db, caseId);
	if (investigation === undefined) return undefined;
	const currentId = investigation.current_verdict_id;
	if (typeof currentId === "number") {
		const row = getVerdictRow(db, currentId);
		if (row !== undefined) {
			const stale =
				row.invalidated_ms !== null && row.invalidated_ms !== undefined;
			return {
				...row,
				stale,
				...(stale ? { stale_reason: "verdict evidence no longer exists" } : {}),
			};
		}
	}
	const legacy = String(investigation.verdict ?? "");
	if (legacy !== "") {
		return {
			verdict: legacy,
			verdict_source: "legacy",
			legacy: true,
			verified: false,
			rule_id: null,
			rule_version: null,
			verdict_reason:
				"legacy free-text verdict — unverified, never rule-derived",
			verdict_ms: Number(investigation.updated_ms ?? 0),
		};
	}
	return null;
}

/** @param {import("better-sqlite3").Database} db @param {number} caseId */
export function listCaseVerdicts(db, caseId) {
	return /** @type {Record<string, unknown>[]} */ (
		db
			.prepare(
				"SELECT * FROM case_verdict WHERE investigation_id = ? ORDER BY verdict_ms DESC, id DESC",
			)
			.all(caseId)
	);
}

/** @param {Record<string, unknown> | undefined} inputs @returns {number[]} */
function inputFlowRefs(inputs) {
	if (inputs === undefined) return [];
	/** @type {number[]} */
	const refs = [];
	for (const key of [
		"control_flow_ids",
		"probe_flow_ids",
		"fixed_probe_flow_ids",
		"positive_control_flow_ids",
	]) {
		const value = inputs[key];
		if (Array.isArray(value)) {
			for (const id of value)
				if (Number.isFinite(Number(id))) refs.push(Number(id));
		}
	}
	return refs;
}

/**
 * Auto-invalidation (Stage 2.5): when evidence flows are deleted, every
 * current rule-derived verdict that references them is marked stale and the
 * deletion is audited. The history row is kept — the conclusion just stops
 * being current evidence-backed.
 * @param {import("better-sqlite3").Database} db
 * @param {number[]} flowIds
 * @returns {number} invalidated verdict rows
 */
export function invalidateVerdictsForFlows(db, flowIds) {
	if (flowIds.length === 0) return 0;
	const deleted = new Set(flowIds.map(Number));
	const current = /** @type {Record<string, unknown>[]} */ (
		db
			.prepare(
				`SELECT cv.* FROM case_verdict cv
				 JOIN investigation i ON i.current_verdict_id = cv.id
				 WHERE cv.invalidated_ms IS NULL AND cv.inputs_json != ''`,
			)
			.all()
	);
	const now = Date.now();
	let invalidated = 0;
	for (const row of current) {
		/** @type {Record<string, unknown>} */
		let inputs = {};
		try {
			inputs = JSON.parse(String(row.inputs_json ?? "{}"));
		} catch {
			inputs = {};
		}
		const refs = inputFlowRefs(inputs);
		if (!refs.some((id) => deleted.has(id))) continue;
		db.prepare("UPDATE case_verdict SET invalidated_ms = ? WHERE id = ?").run(
			now,
			row.id,
		);
		invalidated++;
		addAuditEntry(db, {
			actor: "system",
			action: "case-verdict-invalidated",
			params: JSON.stringify({
				case_id: row.investigation_id,
				verdict_id: row.id,
				deleted_flow_ids: [...deleted].slice(0, 50),
			}),
			resultSummary: "case-verdict-invalidated",
		});
	}
	return invalidated;
}

/**
 * Invalidation after a flow deletion: `ids === null` means the whole history
 * was cleared (every rule-derived verdict loses its evidence at once).
 * @param {import("better-sqlite3").Database} db
 * @param {number[] | null} ids
 * @returns {number} invalidated verdict rows
 */
export function invalidateAfterFlowDeletion(db, ids) {
	if (ids === null) return invalidateAllEvidenceVerdicts(db);
	return invalidateVerdictsForFlows(db, ids);
}

/**
 * Invalidation for a full history clear (clearFlows): every current
 * rule-derived verdict loses its evidence at once.
 * @param {import("better-sqlite3").Database} db
 * @returns {number} invalidated verdict rows
 */
export function invalidateAllEvidenceVerdicts(db) {
	const rows = /** @type {Array<{ id: number }>} */ (
		db
			.prepare(
				"SELECT id FROM case_verdict WHERE invalidated_ms IS NULL AND inputs_json != ''",
			)
			.all()
	);
	if (rows.length === 0) return 0;
	const now = Date.now();
	for (const row of rows) {
		db.prepare("UPDATE case_verdict SET invalidated_ms = ? WHERE id = ?").run(
			now,
			row.id,
		);
	}
	addAuditEntry(db, {
		actor: "system",
		action: "case-verdict-invalidated",
		params: JSON.stringify({
			verdict_ids: rows.map((row) => row.id).slice(0, 100),
			reason: "flow history cleared",
		}),
		resultSummary: "case-verdict-invalidated",
	});
	return rows.length;
}
