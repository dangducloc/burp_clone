// Stage 2.2 / 2.6 — deterministic, versioned verdict rules. Pure catalog:
// no network, no budgets, no clocks. `confirmed`/`fixed` can only come out of
// one of these rules (or an operator override recorded separately by the
// verdict service). The catalog is what `list_verdict_rules` exposes.

/**
 * @typedef {Object} VerdictRuleDef
 * @property {string} id
 * @property {number} version
 * @property {string} class rule class; the computable mechanism must match it
 * @property {string} description
 * @property {string[]} requiredInputs
 * @property {string[]} optionalInputs
 */

/** @type {VerdictRuleDef[]} */
export const VERDICT_RULE_CATALOG = [
	{
		id: "response-differential",
		version: 1,
		class: "differential",
		description:
			"Confirms from repeated probe exchanges against a benign control: every repetition must show the same normalized differential (status/marker) and the same mechanism signal; fewer or disagreeing repetitions yield inconclusive, never confirmed. The fixed variant additionally requires a positive control that is STILL vulnerable on the same stable environment fingerprint — a broken or missing positive control refuses fixed outright. A length-only difference never confirms: conclusions require the declared status/marker expectation.",
		requiredInputs: ["control_flow_ids", "probe_flow_ids", "expectation"],
		optionalInputs: [
			"min_repetitions",
			"fixed_probe_flow_ids",
			"positive_control_flow_ids",
			"prior_normalized_hash",
		],
	},
];

export function listVerdictRules() {
	return VERDICT_RULE_CATALOG.map((rule) => ({
		id: rule.id,
		version: rule.version,
		class: rule.class,
		description: rule.description,
		required_inputs: rule.requiredInputs,
		optional_inputs: rule.optionalInputs,
	}));
}

/**
 * @param {string} id
 * @returns {VerdictRuleDef | undefined}
 */
export function getVerdictRule(id) {
	return VERDICT_RULE_CATALOG.find((rule) => rule.id === id);
}
