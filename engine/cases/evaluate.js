// Stage 2.2 — rule evaluation over recorded case evidence. Loads flows that
// are already linked to the case, normalizes dynamic content, and applies the
// versioned rule. Refusals throw typed errors (no verdict row); supported
// outcomes are recorded through the verdict service as rule-derived verdicts.
// This module owns the dispatcher + the `differential` class; the `oob` and
// `dom` classes live in rule_oast.js / rule_dom.js.
import { flowMessage } from "../api/rest_serialize.js";
import { getFlow } from "../store/repo.js";
import { normalizedEvidenceHash, normalizeEvidence } from "./normalize.js";
import { evaluateDomRule } from "./rule_dom.js";
import { evaluateOobRule } from "./rule_oast.js";
import {
	asFlowIds,
	DEFAULT_REPETITIONS,
	fingerprintFor,
	MAX_REPETITIONS,
	makeRecorder,
	requireCaseFlow,
} from "./rule_shared.js";
import { getVerdictRule } from "./rules.js";

/**
 * @param {import("better-sqlite3").Database} db
 * @param {import("../store/blobs.js").BlobStore | null} blobStore
 * @param {number} flowId
 * @returns {{ flow: Record<string, any>, text: string, normalized: string, hash: string, status: unknown }}
 */
function loadRun(db, blobStore, flowId) {
	const flow = /** @type {Record<string, any>} */ (getFlow(db, flowId));
	const raw = flowMessage(db, blobStore, flowId, "res") ?? Buffer.alloc(0);
	const text = raw.toString("latin1");
	const normalized = normalizeEvidence(text);
	const hash = normalizedEvidenceHash(raw);
	return { flow, text, normalized, hash, status: flow.status };
}

/**
 * @param {Record<string, unknown>} expectation
 * @param {{ status: unknown, normalized: string }} run
 * @param {"probe" | "control" | "fixed_probe"} side
 */
function matchesExpectation(expectation, run, side) {
	const status = expectation[`${side}_status`];
	if (status !== undefined && Number(run.status) !== Number(status))
		return false;
	const contains = expectation[`${side}_contains`];
	if (contains !== undefined && !run.normalized.includes(String(contains)))
		return false;
	const notContains = expectation[`${side}_not_contains`];
	if (notContains !== undefined && run.normalized.includes(String(notContains)))
		return false;
	return true;
}

/** @param {Record<string, unknown>} expectation */
function validateExpectation(expectation) {
	if (typeof expectation !== "object" || expectation === null)
		throw new Error("rule inputs: expectation must be an object");
	const keys = Object.keys(expectation);
	const allowed = [
		"control_status",
		"control_contains",
		"probe_status",
		"probe_contains",
		"probe_not_contains",
		"fixed_probe_status",
		"fixed_probe_not_contains",
	];
	for (const key of keys)
		if (!allowed.includes(key))
			throw new Error(`rule inputs: unknown expectation key ${key}`);
	if (keys.length === 0)
		throw new Error("rule inputs: expectation must declare at least one check");
}

/**
 * Evaluates a verdict rule for a case and records the outcome as a
 * rule-derived verdict. Refusals (unknown rule, missing/broken evidence,
 * broken positive control) throw — they never write a verdict row.
 * @param {import("better-sqlite3").Database} db
 * @param {import("../store/blobs.js").BlobStore | null} blobStore
 * @param {{ caseId: number, ruleId: string, inputs: Record<string, unknown>, actor?: string }} input
 */
export function evaluateVerdictRule(db, blobStore, input) {
	const rule = getVerdictRule(input.ruleId);
	if (rule === undefined) throw new Error(`unknown-rule: ${input.ruleId}`);
	const inputs = input.inputs ?? {};
	for (const key of rule.requiredInputs)
		if (inputs[key] === undefined)
			throw new Error(`rule inputs: missing required input ${key}`);
	if (rule.class === "oob") return evaluateOobRule(db, rule, inputs, input);
	if (rule.class === "dom") return evaluateDomRule(db, rule, inputs, input);
	return evaluateDifferentialRule(db, blobStore, rule, inputs, input);
}

/**
 * The `differential` class evaluator: control + probe exchanges compared on
 * normalized response content. Refusals (missing/broken evidence, broken
 * positive control) throw — they never write a verdict row.
 * @param {import("better-sqlite3").Database} db
 * @param {import("../store/blobs.js").BlobStore | null} blobStore
 * @param {{ id: string, version: number, class: string }} rule
 * @param {Record<string, unknown>} inputs
 * @param {{ caseId: number, actor?: string }} input
 */
function evaluateDifferentialRule(db, blobStore, rule, inputs, input) {
	validateExpectation(
		/** @type {Record<string, unknown>} */ (inputs.expectation ?? {}),
	);
	const minRepetitions =
		inputs.min_repetitions === undefined
			? DEFAULT_REPETITIONS
			: Number(inputs.min_repetitions);
	if (
		!Number.isInteger(minRepetitions) ||
		minRepetitions < 1 ||
		minRepetitions > MAX_REPETITIONS
	)
		throw new Error(
			`rule inputs: min_repetitions must be 1..${MAX_REPETITIONS}`,
		);

	const controlIds = asFlowIds(
		/** @type {unknown[]} */ (inputs.control_flow_ids),
	);
	const probeIds = asFlowIds(/** @type {unknown[]} */ (inputs.probe_flow_ids));
	const controls = controlIds.map((id) =>
		loadRun(db, blobStore, requireCaseFlow(db, input.caseId, id).id),
	);
	const probes = probeIds.map((id) =>
		loadRun(db, blobStore, requireCaseFlow(db, input.caseId, id).id),
	);
	const expectation = /** @type {Record<string, unknown>} */ (
		inputs.expectation
	);

	const record = makeRecorder(db, {
		caseId: input.caseId,
		rule,
		inputs,
		actor: input.actor,
	});

	// Probes: every repetition must match the expectation and agree with the
	// others on status + normalized content (repeatability).
	for (const probe of probes) {
		if (!matchesExpectation(expectation, probe, "probe")) {
			return record(
				"inconclusive",
				"probe exchange did not match the declared expectation — no differential observed",
				fingerprintFor(db, probes[0].flow, rule),
				{ normalized_hash: probes[0].hash },
			);
		}
	}
	const first = probes[0];
	const agree = probes.every(
		(run) => run.status === first.status && run.normalized === first.normalized,
	);
	if (!agree) {
		return record(
			"inconclusive",
			`flaky: probe repetitions disagree on status or normalized content (${probes.length} runs)`,
			fingerprintFor(db, first.flow, rule),
			{ normalized_hash: first.hash },
		);
	}
	if (probes.length < minRepetitions) {
		return record(
			"inconclusive",
			`only ${probes.length} of ${minRepetitions} required repetitions were provided`,
			fingerprintFor(db, first.flow, rule),
			{ normalized_hash: first.hash },
		);
	}

	// Control: benign — must match its own expectation and never show the
	// probe signal. A control that lights up is broken, not vulnerable proof.
	for (const control of controls) {
		if (!matchesExpectation(expectation, control, "control")) {
			return record(
				"inconclusive",
				"control exchange did not match the declared control expectation — control broken",
				fingerprintFor(db, first.flow, rule),
				{ normalized_hash: first.hash },
			);
		}
		const marker = expectation.probe_contains;
		if (typeof marker === "string" && control.normalized.includes(marker)) {
			return record(
				"inconclusive",
				"benign control shows the probe signal — control broken, differential meaningless",
				fingerprintFor(db, first.flow, rule),
				{ normalized_hash: first.hash },
			);
		}
	}

	const fingerprint = fingerprintFor(db, first.flow, rule);
	const marker = expectation.probe_contains;
	// Gate 3C: status-only never confirms. The declared marker must appear in
	// the probe and NOT in the control — a bare status difference (or a
	// markerless content change: length-only, WAF noise) is never evidence.
	const markerDifferential =
		typeof marker === "string" &&
		first.normalized.includes(marker) &&
		!controls.some((control) => control.normalized.includes(marker));
	if (!markerDifferential) {
		return record(
			"inconclusive",
			"no observed marker differential against the control — status-only differences never confirm",
			fingerprint,
			{ normalized_hash: first.hash },
		);
	}

	const priorHash = inputs.prior_normalized_hash;
	if (
		typeof priorHash === "string" &&
		priorHash !== "" &&
		priorHash !== first.hash
	) {
		return record(
			"changed",
			`differential observed across ${probes.length} identical normalized repetitions; content differs from prior confirmed evidence`,
			fingerprint,
			{ normalized_hash: first.hash },
		);
	}
	return record(
		"confirmed",
		`differential observed across ${probes.length} identical normalized repetitions against ${controls.length} benign control exchange(s)`,
		fingerprint,
		{ normalized_hash: first.hash },
	);
}

/**
 * The `fixed` variant: safe probe on the patched target plus a positive
 * control that is STILL vulnerable, on the same stable environment
 * fingerprint. Broken/expired/missing positive control refuses fixed —
 * no verdict row is written.
 * @param {import("better-sqlite3").Database} db
 * @param {import("../store/blobs.js").BlobStore | null} blobStore
 * @param {{ caseId: number, ruleId: string, inputs: Record<string, unknown>, actor?: string }} input
 */
export function evaluateFixedRule(db, blobStore, input) {
	const rule = getVerdictRule(input.ruleId);
	if (rule === undefined) throw new Error(`unknown-rule: ${input.ruleId}`);
	if (rule.class !== "differential")
		throw new Error(
			`fixed-unsupported-for-rule-class: ${rule.id}@${rule.version} (${rule.class}) ships confirm-only`,
		);
	const inputs = input.inputs ?? {};
	const record = makeRecorder(db, {
		caseId: input.caseId,
		rule,
		inputs,
		actor: input.actor,
	});
	const fixedIds = inputs.fixed_probe_flow_ids;
	const positiveIds = inputs.positive_control_flow_ids;
	if (fixedIds === undefined || positiveIds === undefined)
		throw new Error(
			"fixed requires fixed_probe_flow_ids and positive_control_flow_ids",
		);
	const expectation = /** @type {Record<string, unknown>} */ (
		inputs.expectation ?? {}
	);
	const marker = expectation.probe_contains;
	if (typeof marker !== "string" || marker === "")
		throw new Error(
			"fixed requires expectation.probe_contains as the vulnerability marker",
		);

	const fixedProbes = asFlowIds(/** @type {unknown[]} */ (fixedIds)).map((id) =>
		loadRun(db, blobStore, requireCaseFlow(db, input.caseId, id).id),
	);
	const positiveControls = asFlowIds(
		/** @type {unknown[]} */ (positiveIds),
	).map((id) =>
		loadRun(db, blobStore, requireCaseFlow(db, input.caseId, id).id),
	);

	// The positive control must still be vulnerable — otherwise the probe
	// lost its teeth (broken/expired control) and fixed is unknowable.
	for (const control of positiveControls) {
		if (!control.normalized.includes(marker))
			throw new Error("fixed-requires-valid-positive-control");
	}
	const first = fixedProbes[0];
	for (const control of positiveControls) {
		if (
			`${control.flow.scheme}://${control.flow.host}:${control.flow.port}` !==
			`${first.flow.scheme}://${first.flow.host}:${first.flow.port}`
		) {
			throw new Error("fixed-requires-same-environment");
		}
	}
	for (const probe of fixedProbes) {
		if (probe.normalized.includes(marker))
			return record(
				"inconclusive",
				"fixed probe still matches the vulnerable marker — target still vulnerable",
				fingerprintFor(db, first.flow, rule),
			);
	}
	const agree = fixedProbes.every(
		(run) => run.status === first.status && run.normalized === first.normalized,
	);
	if (!agree) {
		return record(
			"inconclusive",
			`flaky: fixed-probe repetitions disagree (${fixedProbes.length} runs)`,
			fingerprintFor(db, first.flow, rule),
		);
	}
	return record(
		"fixed",
		`safe probe no longer matches the marker across ${fixedProbes.length} identical repetitions; positive control still vulnerable on the same stable fingerprint`,
		fingerprintFor(db, first.flow, rule),
	);
}
