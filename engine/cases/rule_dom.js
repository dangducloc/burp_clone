// `dom-sink@1` — the DOM verdict rule (class `dom`). The mechanism is a
// browser-side sink execution reported by the MV3 bridge (`dom_sink_event`),
// not anything in an HTTP response: the proxy sees the request, it cannot see
// that a page assigned a payload into `innerHTML`. Response-body rules can
// never confirm DOM XSS, so these findings stayed operator observations.
//
// Evidence shape: probe flows (page loads that carried the payload), the sink
// events linked to the case, and benign control page loads that must show no
// matching sink signal. A sink event correlates to a probe flow through the
// extension's best-effort `flow_id` link or through exact page-URL equality
// (both sides canonicalized: scheme + host + effective port + path?query).
import { getDomSinkEvent, listDomSinkEvents } from "../store/repo.js";
import {
	asFlowIds,
	asIdList,
	DEFAULT_REPETITIONS,
	fingerprintFor,
	MAX_REPETITIONS,
	makeRecorder,
	requireCaseFlow,
} from "./rule_shared.js";

/** Allowed expectation keys for this rule (declared, never free-form). */
const EXPECTATION_KEYS = ["sink", "contains"];

/**
 * Canonical URL key: scheme://host:effectivePort + path?query.
 * @param {string} raw
 * @returns {string | null}
 */
function urlKey(raw) {
	try {
		const parsed = new URL(raw);
		const scheme = parsed.protocol === "https:" ? "https" : "http";
		const effective =
			parsed.port === ""
				? scheme === "https"
					? 443
					: 80
				: Number(parsed.port);
		return `${scheme}://${parsed.hostname.toLowerCase()}:${effective}${parsed.pathname}${parsed.search}`;
	} catch {
		return null;
	}
}

/**
 * The canonical URL a flow was a request to.
 * @param {Record<string, any>} flow
 */
function flowUrlKey(flow) {
	const scheme = String(flow.scheme ?? "http");
	const port = Number(flow.port ?? 0);
	const effective = port === 0 ? (scheme === "https" ? 443 : 80) : port;
	return `${scheme}://${String(flow.host ?? "").toLowerCase()}:${effective}${String(flow.target ?? "")}`;
}

/**
 * @param {Record<string, any>} sink
 * @param {Record<string, any>} flow
 */
function sinkMatchesFlow(sink, flow) {
	if (sink.flow_id === flow.id) return true;
	const flowKey = flowUrlKey(flow);
	for (const key of [urlKey(sink.page_url), urlKey(sink.frame_url)])
		if (key !== null && key === flowKey) return true;
	return false;
}

/**
 * @param {Record<string, any>} sink
 * @param {Record<string, unknown>} expectation
 */
function sinkMatchesSignal(sink, expectation) {
	if (sink.sink !== expectation.sink) return false;
	const marker = expectation.contains;
	if (typeof marker === "string" && !sink.value.includes(marker)) return false;
	return true;
}

/**
 * Every sink event correlated to one flow by the engine's own correlation
 * (flow_id link or exact page/frame URL match) — used for the control sweep,
 * where a missing correlation would silently hide a broken control.
 * @param {import("better-sqlite3").Database} db
 * @param {Record<string, any>} flow
 */
function eventsForFlow(db, flow) {
	const flowKey = flowUrlKey(flow);
	const rows = [
		...listDomSinkEvents(db, { flowId: flow.id, limit: 100 }),
		...(flowKey === null
			? []
			: /** @type {Array<Record<string, any>>} */ (
					db
						.prepare(
							"SELECT * FROM dom_sink_event WHERE flow_id IS NULL AND (page_url = @url OR frame_url = @url)",
						)
						.all({ url: flowKey })
				)),
	];
	// flow_id-linked rows may repeat with URL matches — dedupe by row id.
	/** @type {Record<string, any>[]} */
	const unique = [];
	const seen = new Set();
	for (const row of rows) {
		if (seen.has(row.id)) continue;
		seen.add(row.id);
		unique.push(row);
	}
	return unique;
}

/**
 * @param {unknown} expectation
 */
function validateDomExpectation(expectation) {
	if (typeof expectation !== "object" || expectation === null)
		throw new Error("rule inputs: expectation must be an object");
	const record = /** @type {Record<string, unknown>} */ (expectation);
	for (const key of Object.keys(record))
		if (!EXPECTATION_KEYS.includes(key))
			throw new Error(`rule inputs: unknown expectation key ${key}`);
	if (typeof record.sink !== "string" || record.sink.length === 0)
		throw new Error("rule inputs: expectation.sink is required");
	if (record.contains !== undefined && typeof record.contains !== "string")
		throw new Error("rule inputs: expectation.contains must be a string");
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {{ id: string, version: number, class: string }} rule
 * @param {Record<string, unknown>} inputs
 * @param {{ caseId: number, actor?: string }} input
 */
export function evaluateDomRule(db, rule, inputs, input) {
	const record = makeRecorder(db, {
		caseId: input.caseId,
		rule,
		inputs,
		actor: input.actor,
	});
	const probeIds = asFlowIds(inputs.probe_flow_ids);
	const controlIds = asFlowIds(inputs.control_flow_ids);
	const sinkIds = asIdList(inputs.dom_sink_event_ids, "dom_sink_event_ids");
	validateDomExpectation(inputs.expectation);
	const expectation = /** @type {Record<string, unknown>} */ (
		inputs.expectation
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
	// Sink events are case evidence like flows: known, linked, complete probe
	// flows carry them. An unlinked event stays outside rule evaluation.
	const sinks = sinkIds.map((id) => {
		const sink = getDomSinkEvent(db, id);
		if (sink === undefined) throw new Error(`unknown-dom-sink-event: #${id}`);
		const linked = db
			.prepare(
				"SELECT 1 FROM evidence_link WHERE investigation_id = ? AND kind = 'dom_sink_event' AND evidence_id = ?",
			)
			.get(input.caseId, id);
		if (linked === undefined)
			throw new Error(
				`evidence-not-linked: dom sink event #${id} is not linked to case #${input.caseId}`,
			);
		return sink;
	});
	const probes = probeIds.map((id) => requireCaseFlow(db, input.caseId, id));
	const controls = controlIds.map((id) =>
		requireCaseFlow(db, input.caseId, id),
	);

	// Controls first: a benign page load that shows the probe signal is a
	// broken control, not vulnerability proof.
	for (const control of controls) {
		const broken = eventsForFlow(db, control).some((sink) =>
			sinkMatchesSignal(sink, expectation),
		);
		if (broken)
			return record(
				"inconclusive",
				`benign control flow #${control.id} shows the ${expectation.sink} sink signal — control broken`,
				fingerprintFor(db, probes[0], rule),
			);
	}
	// Every probe repetition needs >= 1 correlated event matching the
	// expectation; matched-but-never-matching probes are inconclusive.
	for (const [i, probe] of probes.entries()) {
		const correlated = sinks.filter((sink) => sinkMatchesFlow(sink, probe));
		if (correlated.length === 0)
			return record(
				"inconclusive",
				`no correlated DOM sink event for probe repetition ${i + 1} — no sink differential observed`,
				fingerprintFor(db, probe, rule),
			);
		if (!correlated.some((sink) => sinkMatchesSignal(sink, expectation)))
			return record(
				"inconclusive",
				`correlated sink event did not match the declared expectation (type or marker) — no sink differential observed`,
				fingerprintFor(db, probe, rule),
			);
	}
	if (probes.length < minRepetitions)
		return record(
			"inconclusive",
			`only ${probes.length} of ${minRepetitions} required repetitions were provided`,
			fingerprintFor(db, probes[0], rule),
		);
	return record(
		"confirmed",
		`DOM sink differential observed across ${probes.length} probe repetition(s) (sink ${expectation.sink}) against ${controls.length} benign control flow(s)`,
		fingerprintFor(db, probes[0], rule),
	);
}
