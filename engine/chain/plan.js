// Stage 4.2 — typed plan validation. Steps reference ONLY recorded data
// (flows, cases, verdict rules) or PRIOR step ids — never inline credentials,
// never unchecked ids. Typed rejections: unknown-flow, unknown-case,
// unknown-rule, duplicate-step-id, unknown-step-ref, bad-step.

import { getPocTemplate } from "../cases/poc_v1.js";
import { getVerdictRule } from "../cases/rules.js";
import { getFlow, getInvestigation } from "../store/repo.js";

export const STEP_KINDS = [
	"observe",
	"derive",
	"send",
	"compare",
	"attach",
	"verdict",
];

const STEP_ID_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;
const MAX_STEPS = 200;

/**
 * Validates a plan (array of steps or { steps: [...] }) against the
 * database. Returns the normalized steps; every reference must resolve or a
 * typed error is thrown BEFORE anything is stored.
 * @param {import("better-sqlite3").Database} db
 * @param {unknown} planInput
 * @returns {Array<{ id: string, kind: string, params: Record<string, unknown> }>}
 */
export function validatePlan(db, planInput) {
	const raw = /** @type {Record<string, any>} */ (
		typeof planInput === "object" && planInput !== null ? planInput : {}
	);
	const steps = Array.isArray(planInput) ? planInput : raw.steps;
	if (!Array.isArray(steps) || steps.length === 0)
		throw new Error("plan must be a non-empty steps array");
	if (steps.length > MAX_STEPS)
		throw new Error(`plan exceeds ${MAX_STEPS} steps`);
	/** @type {Array<{ id: string, kind: string, params: Record<string, unknown> }>} */
	const normalized = [];
	/** @type {Set<string>} */
	const seen = new Set();
	for (const entry of steps) {
		const step = /** @type {Record<string, any>} */ (
			typeof entry === "object" && entry !== null ? entry : {}
		);
		const id = step.id;
		if (typeof id !== "string" || !STEP_ID_PATTERN.test(id))
			throw new Error(`bad-step: id must match ${STEP_ID_PATTERN.source}`);
		if (seen.has(id)) throw new Error(`duplicate-step-id: ${id}`);
		const kind = step.kind;
		if (!STEP_KINDS.includes(kind))
			throw new Error(
				`bad-step: ${id} kind must be one of ${STEP_KINDS.join(", ")}`,
			);
		const params = /** @type {Record<string, unknown>} */ (
			typeof step.params === "object" && step.params !== null ? step.params : {}
		);
		validateStepParams(db, id, kind, params, seen);
		seen.add(id);
		normalized.push({ id, kind, params });
	}
	return normalized;
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {string} id
 * @param {string} kind
 * @param {Record<string, unknown>} params
 * @param {Set<string>} seen
 */
function validateStepParams(db, id, kind, params, seen) {
	/** @param {unknown} value @param {string} field */
	const requirePriorStep = (value, field) => {
		if (typeof value !== "string" || !seen.has(value))
			throw new Error(
				`unknown-step-ref: ${id} ${field} "${String(value)}" must reference a prior step`,
			);
	};
	switch (kind) {
		case "observe": {
			const flowId = Number(params.flow_id);
			if (!Number.isInteger(flowId) || getFlow(db, flowId) === undefined)
				throw new Error(
					`unknown-flow: ${id} references flow ${String(params.flow_id)}`,
				);
			break;
		}
		case "derive": {
			// Stage 6: a derive materializes from a recorded FLOW (with a
			// versioned mutation) or replays a stored POC v1 template (fresh
			// derived-value extraction per execution). Either way the source is
			// recorded data — raw bytes never bypass the materialiser (I-33).
			const hasFlow = params.flow_id !== undefined;
			const hasPoc = params.poc_id !== undefined;
			if (hasFlow === hasPoc)
				throw new Error(
					`bad-step: ${id} derive requires exactly one of flow_id or poc_id`,
				);
			if (hasFlow) {
				const flowId = Number(params.flow_id);
				if (!Number.isInteger(flowId) || getFlow(db, flowId) === undefined)
					throw new Error(
						`unknown-flow: ${id} references flow ${String(params.flow_id)}`,
					);
				const mutation = params.mutation;
				if (typeof mutation !== "object" || mutation === null)
					throw new Error(`bad-step: ${id} derive requires a mutation object`);
			} else {
				const pocId = Number(params.poc_id);
				if (!Number.isInteger(pocId) || getPocTemplate(db, pocId) === undefined)
					throw new Error(
						`unknown-poc: ${id} references poc ${String(params.poc_id)}`,
					);
			}
			break;
		}
		case "send": {
			const hasRaw = typeof params.request_b64 === "string";
			const hasDeriveRef = typeof params.derive_ref === "string";
			if (hasRaw === hasDeriveRef)
				throw new Error(
					`bad-step: ${id} send requires exactly one of request_b64 or derive_ref`,
				);
			if (hasDeriveRef) requirePriorStep(params.derive_ref, "derive_ref");
			if (
				hasRaw &&
				Buffer.from(/** @type {string} */ (params.request_b64), "base64")
					.length >
					4 * 1024 * 1024
			) {
				throw new Error(`bad-step: ${id} request exceeds 4 MiB`);
			}
			break;
		}
		case "compare": {
			requirePriorStep(params.control_ref, "control_ref");
			requirePriorStep(params.probe_ref, "probe_ref");
			break;
		}
		case "attach": {
			const caseId = Number(params.case_id);
			if (
				!Number.isInteger(caseId) ||
				getInvestigation(db, caseId) === undefined
			)
				throw new Error(
					`unknown-case: ${id} references case ${String(params.case_id)}`,
				);
			requirePriorStep(params.evidence_ref, "evidence_ref");
			break;
		}
		case "verdict": {
			const rule =
				typeof params.rule_id === "string"
					? getVerdictRule(params.rule_id)
					: undefined;
			if (rule === undefined)
				throw new Error(
					`unknown-rule: ${id} references rule ${String(params.rule_id)}`,
				);
			const refs = /** @type {Record<string, unknown>} */ (
				typeof params.refs === "object" && params.refs !== null
					? params.refs
					: {}
			);
			const buckets = Object.values(refs).flat();
			if (buckets.length === 0)
				throw new Error(`bad-step: ${id} verdict requires refs buckets`);
			for (const ref of buckets) requirePriorStep(ref, "refs");
			// oob/dom rules reference non-flow recorded evidence by id (paired
			// OAST tokens, DOM sink events): each id must resolve to a recorded
			// row before the plan is stored — recorded data only (I-33).
			if (rule.class === "oob") {
				requireExistingIds(
					db,
					params.oast_token_ids,
					"oast_token",
					"unknown-oast-token",
					id,
				);
				requireExistingIds(
					db,
					params.control_oast_token_ids,
					"oast_token",
					"unknown-oast-token",
					id,
				);
			}
			if (rule.class === "dom")
				requireExistingIds(
					db,
					params.dom_sink_event_ids,
					"dom_sink_event",
					"unknown-dom-sink-event",
					id,
				);
			break;
		}
		default:
			throw new Error(`bad-step: ${id} unknown kind ${kind}`);
	}
}

/**
 * A verdict-rule evidence id list (OAST tokens, DOM sink events) must be a
 * non-empty integer array whose ids all exist in the named table.
 * @param {import("better-sqlite3").Database} db
 * @param {unknown} value
 * @param {string} table
 * @param {string} code
 * @param {string} id
 */
function requireExistingIds(db, value, table, code, id) {
	if (
		!Array.isArray(value) ||
		value.length === 0 ||
		!value.every((v) => typeof v === "number" && Number.isInteger(v) && v > 0)
	)
		throw new Error(
			`bad-step: ${id} ${code} requires a non-empty integer id array`,
		);
	const stmt = db.prepare(`SELECT 1 FROM ${table} WHERE id = ?`);
	for (const v of value)
		if (stmt.get(v) === undefined)
			throw new Error(`${code}: step "${id}" references ${table} #${v}`);
}
