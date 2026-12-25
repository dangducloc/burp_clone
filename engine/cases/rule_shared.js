// Shared helpers for the verdict-rule evaluators (Stage 2.2 catalog). Pure
// recorded-data access: no network, no budgets, no clocks beyond what the
// recorded rows already carry. Extracted from evaluate.js so the per-class
// rule modules (rule_oast.js, rule_dom.js) and the differential evaluator
// share one implementation without circular imports.
import { getFlow, listScopeRules } from "../store/repo.js";
import { environmentFingerprint } from "./fingerprint.js";
import { recordVerdict } from "./verdict.js";

export const MAX_REPETITIONS = 10;
export const DEFAULT_REPETITIONS = 3;

/**
 * @param {import("better-sqlite3").Database} db
 * @param {number} caseId
 * @param {number} flowId
 */
export function requireCaseFlow(db, caseId, flowId) {
	if (!Number.isInteger(flowId) || flowId < 1)
		throw new Error(`unknown-flow: ${JSON.stringify(flowId)}`);
	const linked = db
		.prepare(
			`SELECT 1 FROM evidence_link WHERE investigation_id = ? AND kind = 'flow' AND evidence_id = ?`,
		)
		.get(caseId, flowId);
	if (linked === undefined)
		throw new Error(
			`evidence-not-linked: flow #${flowId} is not linked to case #${caseId}`,
		);
	const flow = getFlow(db, flowId);
	if (flow === undefined) throw new Error(`unknown-flow: #${flowId}`);
	if (flow.state !== "complete")
		throw new Error(`evidence-incomplete: flow #${flowId} is ${flow.state}`);
	return flow;
}

/** @param {unknown} ids */
export function asFlowIds(ids) {
	if (
		!Array.isArray(ids) ||
		ids.length === 0 ||
		!ids.every((id) => typeof id === "number" && Number.isInteger(id) && id > 0)
	)
		throw new Error(
			"rule inputs: flow id lists must be non-empty integer arrays",
		);
	return /** @type {number[]} */ (ids);
}

/**
 * Non-empty positive-integer id list (token ids, sink-event ids).
 * @param {unknown} ids
 * @param {string} label
 */
export function asIdList(ids, label) {
	if (
		!Array.isArray(ids) ||
		ids.length === 0 ||
		!ids.every((id) => typeof id === "number" && Number.isInteger(id) && id > 0)
	)
		throw new Error(`rule inputs: ${label} must be a non-empty integer array`);
	return /** @type {number[]} */ (ids);
}

/**
 * Stable environment fingerprint for a rule evaluation (ADR-35): target
 * identity + scope + rule id@version. Session metadata is never an input.
 * @param {import("better-sqlite3").Database} db
 * @param {Record<string, any>} flow
 * @param {{ id: string, version: number }} rule
 */
export function fingerprintFor(db, flow, rule) {
	const rules = listScopeRules(db)
		.map((entry) => `${entry.kind}:${entry.host_regex}`)
		.sort();
	return environmentFingerprint({
		target: {
			scheme: String(flow.scheme ?? "http"),
			host: String(flow.host ?? ""),
			port: Number(flow.port ?? 0),
		},
		rule,
		scope: rules.join("|"),
	});
}

/**
 * The one writer shape for rule-derived verdicts: every evaluator records
 * through this closure so rule identity + inputs + fingerprint always travel.
 * @param {import("better-sqlite3").Database} db
 * @param {{ caseId: number, rule: { id: string, version: number }, inputs: Record<string, unknown>, actor?: string }} input
 */
export function makeRecorder(db, input) {
	return (
		/**
		 * @param {"confirmed" | "inconclusive" | "changed" | "fixed"} verdict
		 * @param {string} reason
		 * @param {string} fingerprint
		 * @param {Record<string, unknown>} [extra]
		 */
		(verdict, reason, fingerprint, extra = {}) =>
			recordVerdict(db, {
				caseId: input.caseId,
				verdict,
				source: "rule",
				ruleId: input.rule.id,
				ruleVersion: input.rule.version,
				reason,
				environmentFingerprint: fingerprint,
				inputs: { ...input.inputs, ...extra },
				actor: input.actor,
			})
	);
}
