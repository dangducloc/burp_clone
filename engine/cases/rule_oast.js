// `oast-interaction@1` — the out-of-band verdict rule (class `oob`). The
// mechanism lives OUTSIDE the HTTP response: a callback on the OAST listener
// carrying the token that was planted in the probe. Response-body rules can
// never see this, so blind SSRF and similar OOB findings could only ever be
// operator observations before this rule existed.
//
// Evidence shape: each probe flow is PAIRED with the one OAST token planted
// in it (plan-time validated to exist — I-33 recorded-data references). The
// paired benign control carries its own token that must stay SILENT: any
// callback on a control token means something fetched values it should never
// have seen, so the differential is meaningless. Unknown-token callbacks
// never count (they correlate to no planted payload), and a callback that
// predates its probe exchange cannot be that probe's effect.
import { getOastToken, listOastInteractions } from "../store/repo.js";
import {
	asFlowIds,
	asIdList,
	fingerprintFor,
	makeRecorder,
	requireCaseFlow,
} from "./rule_shared.js";

const MAX_MIN_INTERACTIONS = 10;
const DEFAULT_MIN_INTERACTIONS = 1;

/**
 * Callbacks for one token inside the effect window of a probe flow.
 * @param {import("better-sqlite3").Database} db
 * @param {number} tokenId
 * @param {number} probeTsMs
 * @param {number | undefined} windowMs
 */
function callbacksFor(db, tokenId, probeTsMs, windowMs) {
	const rows = listOastInteractions(db, { tokenId, limit: 50 });
	return rows.filter(
		(row) =>
			row.ts_ms >= probeTsMs &&
			(windowMs === undefined || row.ts_ms <= probeTsMs + windowMs),
	);
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {{ id: string, version: number, class: string }} rule
 * @param {Record<string, unknown>} inputs
 * @param {{ caseId: number, actor?: string }} input
 */
export function evaluateOobRule(db, rule, inputs, input) {
	const record = makeRecorder(db, {
		caseId: input.caseId,
		rule,
		inputs,
		actor: input.actor,
	});
	const probeIds = asFlowIds(inputs.probe_flow_ids);
	const probeTokenIds = asIdList(inputs.oast_token_ids, "oast_token_ids");
	const controlIds = asFlowIds(inputs.control_flow_ids);
	const controlTokenIds = asIdList(
		inputs.control_oast_token_ids,
		"control_oast_token_ids",
	);
	if (probeIds.length !== probeTokenIds.length)
		throw new Error(
			"rule inputs: oast_token_ids must pair 1:1 with probe_flow_ids",
		);
	if (controlIds.length !== controlTokenIds.length)
		throw new Error(
			"rule inputs: control_oast_token_ids must pair 1:1 with control_flow_ids",
		);
	const minInteractions =
		inputs.min_interactions === undefined
			? DEFAULT_MIN_INTERACTIONS
			: Number(inputs.min_interactions);
	if (
		!Number.isInteger(minInteractions) ||
		minInteractions < 1 ||
		minInteractions > MAX_MIN_INTERACTIONS
	)
		throw new Error(
			`rule inputs: min_interactions must be 1..${MAX_MIN_INTERACTIONS}`,
		);
	let windowMs;
	if (inputs.window_ms !== undefined) {
		windowMs = Number(inputs.window_ms);
		if (!Number.isInteger(windowMs) || windowMs < 1)
			throw new Error("rule inputs: window_ms must be a positive integer");
	}
	// A token proves exactly one exchange: reused tokens cannot tell which
	// probe drew the callback.
	const seenTokens = new Set();
	for (const id of [...probeTokenIds, ...controlTokenIds]) {
		if (seenTokens.has(id))
			throw new Error(`rule inputs: oast token #${id} is referenced twice`);
		seenTokens.add(id);
	}
	for (const id of [...probeTokenIds, ...controlTokenIds])
		if (getOastToken(db, id) === undefined)
			throw new Error(`unknown-oast-token: #${id}`);
	const probes = probeIds.map((id) => requireCaseFlow(db, input.caseId, id));
	const controls = controlIds.map((id) =>
		requireCaseFlow(db, input.caseId, id),
	);

	// Control first: a benign token that drew ANY callback breaks the control.
	for (const tokenId of controlTokenIds) {
		const hits = listOastInteractions(db, { tokenId, limit: 1 });
		if (hits.length > 0)
			return record(
				"inconclusive",
				`benign control token #${tokenId} received a callback — control broken, out-of-band differential meaningless`,
				fingerprintFor(db, probes[0], rule),
			);
	}
	// Every probe repetition must have drawn its own callbacks in-window.
	for (const [i, tokenId] of probeTokenIds.entries()) {
		const hits = callbacksFor(db, tokenId, probes[i].ts_ms, windowMs);
		if (hits.length === 0)
			return record(
				"inconclusive",
				`no OAST callback for probe repetition ${i + 1} within the window — no out-of-band differential observed`,
				fingerprintFor(db, probes[0], rule),
			);
		if (hits.length < minInteractions)
			return record(
				"inconclusive",
				`only ${hits.length} of ${minInteractions} required callbacks for probe repetition ${i + 1}`,
				fingerprintFor(db, probes[0], rule),
			);
	}
	return record(
		"confirmed",
		`out-of-band differential observed: ${probes.length} probe repetition(s) each drew >= ${minInteractions} callback(s) on their own tokens; ${controls.length} benign control token(s) received none`,
		fingerprintFor(db, probes[0], rule),
	);
}
