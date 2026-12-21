// Stage 6 — the retest pack: a confirmed case yields a replay recipe from its
// POC v1 template, and every retest run — read-only included — executes under
// its OWN approved retest contract + plan (no pre-contract sends, I-17).
//
// planRetest() is a RECIPE COMPILER: it reads the case's recorded evidence and
// the POC template, then emits a typed chain plan (control replay, N probe
// replays with fresh derived-value extraction per repetition, verdict step)
// plus the narrowest contract that can carry it, stored pending-approval.
// Nothing sends here — approval (UI/CLI) and the chain runner do the rest,
// with write-ahead intent, budgets, audit and needs-resolution semantics.
//
// Verdicts reuse the Stage 2 rules: `fixed` still requires a valid positive
// control (still vulnerable) replayed in-run on the same environment.
import { planChain } from "../chain/service.js";
import { addAuditEntry, getFlow } from "../store/repo.js";
import { getPocTemplate, validatePocTemplate } from "./poc_v1.js";

export const RETEST_RULE_ID = "response-differential";
const DEFAULT_REPETITIONS = 3;
const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** @param {string} pattern */
function escapeRegex(pattern) {
	return pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {number} caseId
 * @param {"baseline" | "proof" | "retest"} role
 */
function newestEvidenceFlow(db, caseId, role) {
	const row = /** @type {{ evidence_id: number } | undefined} */ (
		db
			.prepare(
				`SELECT evidence_id FROM evidence_link
				 WHERE investigation_id = ? AND kind = 'flow' AND role = ?
				 ORDER BY created_ms DESC, id DESC LIMIT 1`,
			)
			.get(caseId, role)
	);
	return row?.evidence_id;
}

/** @param {unknown} method */
const isWrite = (method) => WRITE_METHODS.has(String(method));

/**
 * @param {import("better-sqlite3").Database} db
 * @param {number} caseId
 * @param {number} pocId
 * @param {{ repetitions?: number, mode?: "confirm" | "fixed", positiveControlFlowId?: number, actor?: string }} [opts]
 */
export function planRetest(db, caseId, pocId, opts = {}) {
	const mode = opts.mode ?? "confirm";
	if (mode !== "confirm" && mode !== "fixed")
		throw new Error("retest mode must be confirm or fixed");
	const repetitions = opts.repetitions ?? DEFAULT_REPETITIONS;
	if (!Number.isInteger(repetitions) || repetitions < 1 || repetitions > 10)
		throw new Error("retest repetitions must be 1..10");
	const poc = getPocTemplate(db, pocId);
	if (poc === undefined) throw new Error("poc-template-not-found");
	if (Number(poc.investigation_id) !== Number(caseId))
		throw new Error("poc-not-in-case: the template belongs to another case");
	if (
		poc.expires_ms !== null &&
		poc.expires_ms !== undefined &&
		Number(poc.expires_ms) < Date.now()
	)
		throw new Error("poc-expired: renew the template before retesting");
	const template = validatePocTemplate(JSON.parse(String(poc.template_json)));
	const request = /** @type {Record<string, any>} */ (template.request);
	const expectation = parseExpectation(poc.expectation_json);
	const target = `${request.scheme}://${request.host}:${request.port}`;
	/** @type {Array<{ id: string, kind: string, params: Record<string, unknown> }>} */
	const steps = [];
	/** @type {Array<{ method: string, path: string, probe: boolean }>} */
	const sends = [];

	if (mode === "confirm") {
		// The benign control is a fresh replay of the case's baseline evidence —
		// a real control exchange on the current environment (I-24), not a
		// reference to stale bytes.
		const baselineFlowId = newestEvidenceFlow(db, caseId, "baseline");
		if (baselineFlowId === undefined)
			throw new Error(
				"retest-needs-baseline: link a baseline flow to the case",
			);
		const baseline = getFlow(db, baselineFlowId);
		if (baseline === undefined)
			throw new Error("retest-needs-baseline: baseline flow is gone");
		steps.push({
			id: "control-derive",
			kind: "derive",
			params: { flow_id: baselineFlowId, mutation: { op: "replay" } },
		});
		steps.push({
			id: "control-send",
			kind: "send",
			params: { derive_ref: "control-derive" },
		});
		sends.push({
			method: String(baseline.method),
			path: String(baseline.target),
			probe: false,
		});
	}
	for (let index = 1; index <= repetitions; index++) {
		// Safe-method probes are active probes of the confirmed finding: they
		// are marked probe and need probe allowlist + budget. Write-method
		// retests ride the write class only (probe lists refuse non-safe
		// methods by construction).
		const isProbe = !isWrite(request.method);
		steps.push({
			id: `probe-derive-${index}`,
			kind: "derive",
			params: { poc_id: pocId },
		});
		steps.push({
			id: `probe-send-${index}`,
			kind: "send",
			params: { derive_ref: `probe-derive-${index}`, probe: isProbe },
		});
		sends.push({
			method: String(request.method),
			path: String(request.path),
			probe: isProbe,
		});
	}
	if (mode === "fixed") {
		// `fixed` needs a positive control that is STILL vulnerable (I-25):
		// the operator points at a recorded flow that demonstrates the class is
		// still detectable; it is replayed in-run so the rule sees a fresh
		// exchange on the same environment.
		const positiveFlowId = Number(opts.positiveControlFlowId);
		if (!Number.isInteger(positiveFlowId) || positiveFlowId < 1)
			throw new Error(
				"fixed requires positive_control_flow_id (a recorded still-vulnerable flow)",
			);
		const positive = getFlow(db, positiveFlowId);
		if (positive === undefined)
			throw new Error("unknown-flow: positive control flow is gone");
		steps.push({
			id: "positive-derive",
			kind: "derive",
			params: { flow_id: positiveFlowId, mutation: { op: "replay" } },
		});
		steps.push({
			id: "positive-send",
			kind: "send",
			params: { derive_ref: "positive-derive" },
		});
		sends.push({
			method: String(positive.method),
			path: String(positive.target),
			probe: false,
		});
	}
	/** @type {Record<string, string[]>} */
	const refs = {};
	if (mode === "confirm") refs.control = ["control-send"];
	else refs.positive_control = ["positive-send"];
	refs[mode === "confirm" ? "probe" : "fixed_probe"] = steps
		.filter((step) => step.id.startsWith("probe-send-"))
		.map((step) => step.id);
	steps.push({
		id: "verdict",
		kind: "verdict",
		params: {
			case_id: caseId,
			rule_id: RETEST_RULE_ID,
			...(mode === "fixed" ? { mode: "fixed" } : {}),
			refs,
			expectation,
			min_repetitions: repetitions,
		},
	});

	const contract = buildRetestContract(target, sends);
	const planned = planChain(db, {
		contract,
		plan: steps,
		actor: "user",
	});
	addAuditEntry(db, {
		actor: /** @type {"user" | "agent" | "system"} */ (opts.actor ?? "user"),
		action: "retest-planned",
		params: JSON.stringify({
			case_id: caseId,
			poc_id: pocId,
			run_id: planned.run_id,
			mode,
			repetitions,
		}),
		resultSummary: `retest planned for case ${caseId} from POC ${pocId} (${mode})`,
	});
	return {
		...planned,
		case_id: caseId,
		poc_id: pocId,
		mode,
		repetitions,
		contract_target: target,
	};
}

/** @param {unknown} raw */
function parseExpectation(raw) {
	if (typeof raw !== "string" || raw.trim() === "")
		throw new Error(
			"retest-expectation-missing: the POC template declares no expectation",
		);
	const parsed = JSON.parse(raw);
	if (
		typeof parsed !== "object" ||
		parsed === null ||
		Object.keys(parsed).length === 0
	)
		throw new Error(
			"retest-expectation-missing: the POC template declares no expectation",
		);
	return parsed;
}

/**
 * The narrowest contract that can carry the retest: one allowlist entry per
 * distinct method+route actually planned, budgets exactly equal to the planned
 * send counts, everything else zero. Lab mode only — retests run against
 * operator-configured lab targets.
 * @param {string} target
 * @param {Array<{ method: string, path: string, probe: boolean }>} sends
 */
function buildRetestContract(target, sends) {
	/** @type {string[]} */
	const read = [];
	/** @type {string[]} */
	const write = [];
	/** @type {string[]} */
	const probe = [];
	let writeBudget = 0;
	let probeBudget = 0;
	let maxSends = 0;
	for (const send of sends) {
		maxSends += 1;
		const entry = `${send.method} ^${escapeRegex(send.path)}$`;
		if (isWrite(send.method)) {
			if (!write.includes(entry)) write.push(entry);
			writeBudget += 1;
			continue;
		}
		if (!read.includes(entry)) read.push(entry);
		if (send.probe) {
			if (!probe.includes(entry)) probe.push(entry);
			probeBudget += 1;
		}
	}
	return {
		version: 1,
		target,
		mode: "lab",
		read_allowlist: read,
		write_allowlist: write,
		probe_allowlist: probe,
		deny_routes: [],
		write_budget: writeBudget,
		probe_budget: probeBudget,
		max_steps: 1 + sends.length * 2,
		max_sends: maxSends,
		max_wall_ms: 120_000,
		expires_ms: 3_600_000,
	};
}
