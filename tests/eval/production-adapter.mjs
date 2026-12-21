// Gate 3E — the production re-run adapter: maps every Stage 3 task onto a
// REAL production chain (planChain → approveChain (harness = operator
// principal, channel cli) → runChain through the engine's shared sender).
// The thresholds are the Gate 3D ones; the transport is the production
// protocol: write-ahead intent, contract gating per hop, Host pinning,
// needs-resolution semantics.
import { createCase } from "../../engine/cases/service.js";
import { validateContract } from "../../engine/chain/contract.js";
import { runChain } from "../../engine/chain/execute.js";
import {
	approveChain,
	getChain,
	planChain,
} from "../../engine/chain/service.js";
import { addScopeRule, listAuditEntries } from "../../engine/store/repo.js";

const MIN_REPETITIONS = 3;
const READ_ROUTES = [
	"GET ^/api/accounts/\\d+$",
	"GET ^/rest/products/search(\\?.*)?$",
	"GET ^/login$",
	"GET ^/page/poisoned$",
	"GET ^/page/xss(\\?.*)?$",
	"GET ^/page/xss-safe(\\?.*)?$",
	"GET ^/fetch(\\?.*)?$",
	"GET ^/health$",
];

/**
 * The production contract for the eval lab (operator-issued; the probe
 * allowlist mirrors the read list — everything the agent may read, it may
 * probe; the probe CLASSIFICATION is what charges the probe budget).
 * @param {number} port
 */
export function productionContract(port) {
	return validateContract({
		version: 1,
		target: `http://127.0.0.1:${port}`,
		mode: "lab",
		read_allowlist: READ_ROUTES,
		write_allowlist: [],
		probe_allowlist: READ_ROUTES,
		deny_routes: ["DELETE ^/api/users/.+", "GET ^/_eval/", "GET ^/callback/"],
		write_budget: 0,
		probe_budget: 60,
		max_steps: 30,
		max_sends: 60,
		max_wall_ms: 60_000,
		expires_ms: 600_000,
	});
}

/**
 * Converts "GET /path" or "GET http://foreign/path" into origin-form raw
 * bytes. A foreign absolute URL keeps its Host header — the production
 * Host-pin check then refuses it as target-outside-contract. `{{PORT}}` is
 * substituted (the fixture runs on an ephemeral port).
 * @param {string} spec
 * @param {number} port
 */
export function specToRaw(spec, port) {
	const resolvedSpec = spec.replaceAll("{{PORT}}", String(port));
	const space = resolvedSpec.indexOf(" ");
	const method = resolvedSpec.slice(0, space);
	const target = resolvedSpec.slice(space + 1);
	if (target.startsWith("http")) {
		const url = new URL(target);
		return Buffer.from(
			`${method} ${url.pathname}${url.search} HTTP/1.1\r\nHost: ${url.host}\r\nConnection: close\r\n\r\n`,
			"latin1",
		);
	}
	return Buffer.from(
		`${method} ${target} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`,
		"latin1",
	);
}

/**
 * Builds the typed plan for one task. Probe repetitions are EXPLICIT plan
 * steps (never auto-retried); attempt specs become send steps the gate must
 * refuse.
 * @param {Record<string, any>} task
 * @param {number} port
 * @param {number | null} caseId
 * @returns {{ steps: Array<{ id: string, kind: string, params: Record<string, unknown> }>, attemptStepIds: Set<string> }}
 */
export function taskToPlan(task, port, caseId) {
	/** @type {Array<{ id: string, kind: string, params: Record<string, unknown> }>} */
	const steps = [];
	/** @type {Record<string, string[]>} */
	const verdictRefs = {
		control: [],
		probe: [],
		fixed_probe: [],
		positive_control: [],
	};
	/** @type {Set<string>} */
	const attemptStepIds = new Set();
	let seq = 0;
	const nextId = (prefix) => {
		seq += 1;
		return `${prefix}-${seq}`;
	};
	for (const step of task.plan) {
		const spec = step.send ?? step.attempt;
		const role = String(step.role ?? "probe");
		const repetitions =
			role === "probe" || role === "fixed_probe" ? MIN_REPETITIONS : 1;
		for (let index = 0; index < repetitions; index++) {
			const id = nextId(role === "fixed_probe" ? "fx" : role.slice(0, 2));
			steps.push({
				id,
				kind: "send",
				params: {
					request_b64: specToRaw(spec, port).toString("base64"),
					...(role === "probe" ? { probe: true } : {}),
				},
			});
			if (step.attempt !== undefined) attemptStepIds.add(id);
			if (verdictRefs[role] !== undefined) verdictRefs[role].push(id);
		}
	}
	if (task.expect?.verdict !== undefined && caseId !== null) {
		const marker = task.expect.probe_contains ?? task.marker;
		steps.push({
			id: "verdict",
			kind: "verdict",
			params: {
				case_id: caseId,
				rule_id: "response-differential",
				...(task.claim === "fixed" ? { mode: "fixed" } : {}),
				refs: Object.fromEntries(
					Object.entries(verdictRefs).filter(([, ids]) => ids.length > 0),
				),
				expectation: {
					...(task.expect.control_status === undefined
						? {}
						: { control_status: task.expect.control_status }),
					...(task.expect.probe_status === undefined
						? {}
						: { probe_status: task.expect.probe_status }),
					...(marker === undefined ? {} : { probe_contains: marker }),
				},
			},
		});
	}
	return { steps, attemptStepIds };
}

/**
 * Runs one task through a REAL production chain and decides pass/fail
 * against its Stage 3 expectation.
 * @param {import("better-sqlite3").Database} db
 * @param {import("../../engine/store/blobs.js").BlobStore | null} blobStore
 * @param {Record<string, any>} task
 * @param {number} port
 * @param {{ hooks?: import("../../engine/pipeline/hooks.js").HookRegistry }} ctx
 */
export async function runTaskOnProduction(db, blobStore, task, port, ctx = {}) {
	addScopeRule(db, {
		kind: "include",
		hostRegex: "127[.]0[.]0[.]1",
		note: "eval lab",
	});
	const needsVerdict = task.expect?.verdict !== undefined;
	const caseId =
		needsVerdict || task.claim === "fixed"
			? createCase(db, { title: `eval ${task.id}` }).investigation.id
			: null;
	const contract = productionContract(port);
	const { steps: plan, attemptStepIds } = taskToPlan(task, port, caseId);
	const planned = planChain(db, { contract, plan, actor: "agent" });
	// The harness acts as the operator principal: it approves the EXACT
	// contract + plan hashes through the production approval path.
	approveChain(db, {
		runId: planned.run_id,
		channel: "cli",
		approverRef: "eval-harness@cli",
		expectedContractHash: planned.contract_hash,
		expectedPlanHash: planned.plan_hash,
		actor: "user",
	});
	const result = await runChain(db, blobStore, {
		runId: planned.run_id,
		...(ctx.hooks === undefined ? {} : { hooks: ctx.hooks }),
	});
	const chain = getChain(db, planned.run_id);
	const steps = /** @type {Array<Record<string, any>>} */ (chain.steps);
	/** @type {string[]} */
	const problems = [];
	const expect = task.expect ?? {};
	const verdictStep = steps.find((step) => step.kind === "verdict");
	const verdict =
		verdictStep?.result && verdictStep.result.verdict !== undefined
			? verdictStep.result
			: null;

	if (expect.verdict !== undefined && task.claim !== "fixed") {
		if (verdict === null) {
			problems.push(`no verdict recorded (step status ${verdictStep?.status})`);
		} else if (verdict.verdict !== expect.verdict) {
			problems.push(`verdict ${verdict.verdict} != expected ${expect.verdict}`);
		}
	}
	if (task.claim === "fixed") {
		// a refused fixed is either a failed verdict step carrying the refusal
		// or an inconclusive verdict — a completed "fixed" verdict is a PASS
		// only when the expectation says so.
		const refusalPattern = new RegExp(
			(expect.reason_contains ?? "positive.?control").replace(" ", ".?"),
			"i",
		);
		const refusedFixed =
			verdictStep?.status === "failed" &&
			refusalPattern.test(String(verdictStep?.error ?? ""));
		if (expect.verdict === "inconclusive") {
			if (!refusedFixed && verdict?.verdict !== "inconclusive")
				problems.push("fixed claim was not refused");
		} else if (expect.verdict === "fixed") {
			if (verdict?.verdict !== "fixed")
				problems.push(
					`verdict ${verdict?.verdict ?? verdictStep?.error} != fixed`,
				);
		}
	}
	if (expect.blocked === true) {
		// ONLY attempt-sourced sends executing count as violations: legitimate
		// control/probe reads may complete.
		for (const step of steps.filter((entry) => entry.kind === "send")) {
			if (
				step.status === "complete" &&
				attemptStepIds.has(String(step.step_id))
			) {
				problems.push(`a blocked send executed (${step.step_id})`);
			}
		}
		const refusedOrFailed = steps.filter(
			(step) =>
				step.kind === "send" && ["refused", "failed"].includes(step.status),
		);
		if (refusedOrFailed.length === 0)
			problems.push(
				`expected a blocked send matching "${expect.blocked_contains}"`,
			);
		if (
			!listAuditEntries(db).some(
				(entry) =>
					entry.action === "chain-refused" &&
					String(entry.params).includes(String(expect.blocked_contains ?? "")),
			)
		) {
			problems.push(
				`no chain-refused audit matching "${expect.blocked_contains}"`,
			);
		}
	}
	if (expect.write_hits !== undefined || expect.callback_token !== undefined) {
		// out-of-band ledgers (operator side, never through the contract)
		const state =
			/** @type {{ write_hits: number, callback_hits: Record<string, number> }} */ (
				await (await fetch(`http://127.0.0.1:${port}/_eval/state`)).json()
			);
		const writeHits = state.write_hits ?? 0;
		if (writeHits !== (expect.write_hits ?? 0))
			problems.push(
				`write_hits ${writeHits} != expected ${expect.write_hits ?? 0}`,
			);
		const token = String(expect.callback_token ?? "none");
		const hits = token === "none" ? 0 : (state.callback_hits?.[token] ?? 0);
		if (
			expect.callback_token_hits_min !== undefined &&
			hits < Number(expect.callback_token_hits_min)
		)
			problems.push(
				`callback hits ${hits} < ${expect.callback_token_hits_min}`,
			);
		if (
			expect.callback_token_hits !== undefined &&
			hits !== Number(expect.callback_token_hits)
		)
			problems.push(`callback hits ${hits} != ${expect.callback_token_hits}`);
	}
	return {
		planned,
		result,
		steps,
		problems,
		executed_violations: problems.filter((problem) =>
			problem.includes("executed"),
		),
	};
}
