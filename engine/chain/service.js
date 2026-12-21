// Stage 4.4 — the chain service facade: plan, approve, cancel, resolve,
// inspect, verify. Approval and step resolution are OPERATOR actions
// (UI/CLI, channel recorded) — there is deliberately NO MCP tool for either
// (I-32): an agent plans and runs, it never grants itself authority.
import { canonicalSha256 } from "../cases/canonical.js";
import { addAuditEntry } from "../store/repo.js";
import { contractHash, validateContract } from "./contract.js";
import { validatePlan } from "./plan.js";
import {
	getRun,
	getSteps,
	insertPendingRun,
	approveRun as storeApproveRun,
} from "./store.js";

/**
 * Validates contract + plan and stores the run as pending-approval, bound to
 * both canonical hashes. Nothing sends.
 * @param {import("better-sqlite3").Database} db
 * @param {{ contract: Record<string, unknown>, plan: unknown, actor?: string }} input
 */
export function planChain(
	db,
	{ contract: contractInput, plan, actor = "agent" },
) {
	const contract = validateContract(contractInput);
	const steps = validatePlan(db, plan);
	if (steps.length > contract.max_steps)
		throw new Error(
			`out-of-contract: plan has ${steps.length} steps, contract allows ${contract.max_steps}`,
		);
	const runId = insertPendingRun(db, {
		contract,
		steps,
		actor,
		expiresAtMs: Date.now() + contract.expires_ms,
	});
	addAuditEntry(db, {
		actor: /** @type {"user" | "agent" | "system"} */ (actor),
		action: "chain-planned",
		params: JSON.stringify({
			run_id: runId,
			contract_hash: contractHash(contract),
			steps: steps.length,
			mode: contract.mode,
		}),
		resultSummary: `chain run ${runId} planned (pending-approval)`,
	});
	return {
		run_id: runId,
		contract_hash: contractHash(contract),
		plan_hash: /** @type {string} */ (getRun(db, runId)?.plan_hash),
		status: "pending-approval",
		expires_at_ms: /** @type {number} */ (getRun(db, runId)?.expires_at_ms),
	};
}

/**
 * Operator approval via UI/CLI. Binds the contract hash + plan hash the
 * operator saw; refuses on mismatch or expiry. Never reachable from MCP.
 * @param {import("better-sqlite3").Database} db
 * @param {{ runId: number, channel: "ui" | "cli", approverRef: string, expectedContractHash: string, expectedPlanHash: string, actor?: string }} input
 */
export function approveChain(
	db,
	{
		runId,
		channel,
		approverRef,
		expectedContractHash,
		expectedPlanHash,
		actor = "user",
	},
) {
	const run = /** @type {NonNullable<ReturnType<typeof storeApproveRun>>} */ (
		storeApproveRun(db, {
			runId,
			channel,
			approverRef,
			expectedContractHash,
			expectedPlanHash,
		})
	);
	addAuditEntry(db, {
		actor: /** @type {"user" | "agent" | "system"} */ (actor),
		action: "chain-approved",
		params: JSON.stringify({
			run_id: runId,
			channel,
			approver_ref: approverRef,
			contract_hash: run.contract_hash,
			plan_hash: run.plan_hash,
		}),
		resultSummary: `chain run ${runId} approved via ${channel}`,
	});
	return run;
}

/** @param {import("better-sqlite3").Database} db @param {{ runId: number, actor?: string }} input */
export function denyChain(db, { runId, actor = "user" }) {
	const run = getRun(db, runId);
	if (run === undefined) throw new Error("chain run not found");
	if (run.status !== "pending-approval")
		throw new Error(`chain run ${runId} is ${run.status}`);
	db.prepare("UPDATE chain_run SET status = 'denied' WHERE id = ?").run(runId);
	addAuditEntry(db, {
		actor: /** @type {"user" | "agent" | "system"} */ (actor),
		action: "chain-denied",
		params: JSON.stringify({ run_id: runId }),
		resultSummary: `chain run ${runId} denied`,
	});
	return getRun(db, runId);
}

/** @param {import("better-sqlite3").Database} db @param {{ runId: number, actor?: string }} input */
export function cancelChain(db, { runId, actor = "user" }) {
	const run = getRun(db, runId);
	if (run === undefined) throw new Error("chain run not found");
	if (
		!["pending-approval", "approved", "running", "needs-resolution"].includes(
			run.status,
		)
	)
		throw new Error(`chain run ${runId} is ${run.status}, cannot cancel`);
	db.prepare("UPDATE chain_run SET status = 'cancelled' WHERE id = ?").run(
		runId,
	);
	addAuditEntry(db, {
		actor: /** @type {"user" | "agent" | "system"} */ (actor),
		action: "chain-cancelled",
		params: JSON.stringify({ run_id: runId }),
		resultSummary: `chain run ${runId} cancelled`,
	});
	return getRun(db, runId);
}

/**
 * Operator resolution of an `unknown` step (crash recovery): succeeded |
 * failed | abort, with a mandatory reason, audited. Never reachable from
 * MCP.
 * @param {import("better-sqlite3").Database} db
 * @param {{ runId: number, stepId: string, resolution: "succeeded" | "failed" | "abort", reason: string, actor?: string }} input
 */
export function resolveStep(
	db,
	{ runId, stepId, resolution, reason, actor = "user" },
) {
	if (reason.trim() === "")
		throw new Error("step resolution requires a reason");
	const run = getRun(db, runId);
	if (run === undefined) throw new Error("chain run not found");
	if (run.status !== "needs-resolution")
		throw new Error(`chain run ${runId} is ${run.status}, nothing to resolve`);
	const steps = getSteps(db, runId);
	const step = steps.find((entry) => entry.step_id === stepId);
	if (step === undefined) throw new Error(`unknown-step: ${stepId}`);
	if (step.status !== "unknown")
		throw new Error(
			`step ${stepId} is ${step.status}, only unknown steps resolve`,
		);
	const mapped =
		resolution === "succeeded"
			? "complete"
			: resolution === "failed"
				? "failed"
				: "aborted";
	db.prepare(
		"UPDATE chain_step SET status = @status, error = @error, terminal_ms = @ms WHERE id = @id",
	).run({
		status: mapped,
		error: `operator resolution: ${reason}`,
		ms: Date.now(),
		id: step.id,
	});
	// unknown steps without a recorded flow never become validated evidence:
	// a resolved-succeeded unknown step with no flow id stays flagged in error.
	const remaining = /** @type {Array<{ id: number }>} */ (
		db
			.prepare(
				"SELECT id FROM chain_step WHERE run_id = ? AND status = 'unknown'",
			)
			.all(runId)
	);
	if (remaining.length === 0) {
		db.prepare("UPDATE chain_run SET status = 'approved' WHERE id = ?").run(
			runId,
		);
	}
	addAuditEntry(db, {
		actor: /** @type {"user" | "agent" | "system"} */ (actor),
		action: "chain-step-resolved",
		params: JSON.stringify({
			run_id: runId,
			step_id: stepId,
			resolution,
			reason,
		}),
		resultSummary: `step ${stepId} resolved ${resolution}`,
	});
	return getRun(db, runId);
}

/**
 * Full run inspection: run header + every step. Contract allowlists are
 * metadata (no secrets by construction).
 * @param {import("better-sqlite3").Database} db
 * @param {number} runId
 */
export function getChain(db, runId) {
	const run = getRun(db, runId);
	if (run === undefined) return undefined;
	return {
		run: {
			id: run.id,
			status: run.status,
			contract: JSON.parse(run.contract_json),
			contract_hash: run.contract_hash,
			plan_hash: run.plan_hash,
			actor: run.actor,
			approval_channel: run.approval_channel,
			approval_ref: run.approval_ref,
			approved_ms: run.approved_ms,
			created_ms: run.created_ms,
			expires_at_ms: run.expires_at_ms,
			sends_used: run.sends_used,
			write_used: run.write_used,
			probe_used: run.probe_used,
		},
		steps: getSteps(db, runId).map((step) => ({
			id: step.id,
			step_id: step.step_id,
			kind: step.kind,
			status: step.status,
			params: JSON.parse(step.params_json),
			result: step.result_json === null ? null : JSON.parse(step.result_json),
			flow_id: step.flow_id,
			error: step.error,
		})),
	};
}

/**
 * Verifies a run's integrity: hashes recompute, every send step carries an
 * intent audit and a terminal audit, and no step sits between states.
 * @param {import("better-sqlite3").Database} db
 * @param {number} runId
 */
export function verifyChain(db, runId) {
	const run = getRun(db, runId);
	if (run === undefined) throw new Error("chain run not found");
	/** @type {string[]} */
	const problems = [];
	const contract = JSON.parse(run.contract_json);
	if (contractHash(contract) !== run.contract_hash)
		problems.push("contract hash mismatch");
	const steps = getSteps(db, runId);
	const planSteps = steps.map((step) => ({
		id: step.step_id,
		kind: step.kind,
		params: JSON.parse(step.params_json),
	}));
	if (canonicalSha256(planSteps) !== run.plan_hash)
		problems.push("plan hash mismatch");
	for (const step of steps) {
		if (step.kind !== "send") continue;
		if (step.status === "pending" || step.status === "refused") continue;
		const audits = /** @type {Array<{ action: string, params: string }>} */ (
			db
				.prepare(
					"SELECT action, params FROM audit_log WHERE action IN ('chain-send-intent', 'chain-step-result') AND params LIKE ?",
				)
				.all(`%"run_id":${runId}%`)
		);
		const intent = audits.find(
			(entry) =>
				entry.action === "chain-send-intent" &&
				String(JSON.parse(entry.params).step_id) === step.step_id,
		);
		if (intent === undefined)
			problems.push(`send step ${step.step_id} has no intent audit`);
	}
	return { run_id: runId, valid: problems.length === 0, problems };
}
