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
	{
		id: "oast-interaction",
		version: 1,
		class: "oob",
		description:
			"Confirms out-of-band findings (blind SSRF and similar) where the mechanism is an OAST callback, not a response: every probe flow is paired with the one OAST token planted in it, and each token must have drawn at least min_interactions callbacks after its probe exchange was recorded (inside window_ms when declared). Paired benign control tokens must stay silent — any callback on a control token is a broken control. Unknown-token callbacks never count; reused tokens are refused. No fixed variant.",
		requiredInputs: [
			"probe_flow_ids",
			"oast_token_ids",
			"control_flow_ids",
			"control_oast_token_ids",
		],
		optionalInputs: ["min_interactions", "window_ms"],
	},
	{
		id: "dom-sink",
		version: 1,
		class: "dom",
		description:
			"Confirms DOM findings where the mechanism is a browser sink execution reported by the MV3 bridge (dom_sink_event), not a response marker: every probe flow must correlate to at least one linked sink event matching the declared expectation (sink type, optional marker), correlated through the extension's flow_id link or exact page-URL equality. Benign control page loads must show no matching sink signal. No fixed variant.",
		requiredInputs: [
			"probe_flow_ids",
			"control_flow_ids",
			"dom_sink_event_ids",
			"expectation",
		],
		optionalInputs: ["min_repetitions"],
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
