// Stage 4.3 — chain persistence: runs, steps, budgets and the write-ahead
// intent transaction. Session execution state by policy (snapshot: exclude)
// — approvals and runs die with the engine session, never travel in
// snapshots.
import { canonicalSha256 } from "../cases/canonical.js";
import { addAuditEntry } from "../store/repo.js";

/**
 * @typedef {Object} ChainRunRow
 * @property {number} id
 * @property {string} contract_json
 * @property {string} contract_hash
 * @property {string} plan_json
 * @property {string} plan_hash
 * @property {string} status
 * @property {string} actor
 * @property {string | null} approval_channel
 * @property {string | null} approval_ref
 * @property {number | null} approved_ms
 * @property {number} created_ms
 * @property {number} expires_at_ms
 * @property {number} sends_used
 * @property {number} write_used
 * @property {number} probe_used
 */

/** @param {import("better-sqlite3").Database} db @param {number} id */
export function getRun(db, id) {
	return /** @type {ChainRunRow | undefined} */ (
		db.prepare("SELECT * FROM chain_run WHERE id = ?").get(id)
	);
}

/** @param {import("better-sqlite3").Database} db @param {number} id */
export function getSteps(db, id) {
	return /** @type {Array<Record<string, any>>} */ (
		db.prepare("SELECT * FROM chain_step WHERE run_id = ? ORDER BY id").all(id)
	);
}

/**
 * Stores a validated plan + contract as pending-approval, both hashes bound.
 * @param {import("better-sqlite3").Database} db
 * @param {{ contract: Record<string, any>, steps: Array<{ id: string, kind: string, params: Record<string, unknown> }>, actor: string, expiresAtMs: number }} input
 */
export function insertPendingRun(db, { contract, steps, actor, expiresAtMs }) {
	const contractJson = JSON.stringify(contract);
	const planJson = JSON.stringify(steps);
	const runId = db.transaction(() => {
		const info = db
			.prepare(
				`INSERT INTO chain_run (contract_json, contract_hash, plan_json, plan_hash,
				 status, actor, created_ms, expires_at_ms)
				 VALUES (@contractJson, @contractHash, @planJson, @planHash,
				 'pending-approval', @actor, @createdMs, @expiresAtMs)`,
			)
			.run({
				contractJson,
				contractHash: canonicalSha256(contract),
				planJson,
				planHash: canonicalSha256(steps),
				actor,
				createdMs: Date.now(),
				expiresAtMs,
			});
		const id = Number(info.lastInsertRowid);
		const insertStep = db.prepare(
			`INSERT INTO chain_step (run_id, step_id, kind, params_json, status)
			 VALUES (@runId, @stepId, @kind, @paramsJson, 'pending')`,
		);
		for (const step of steps) {
			insertStep.run({
				runId: id,
				stepId: step.id,
				kind: step.kind,
				paramsJson: JSON.stringify(step.params),
			});
		}
		return id;
	})();
	return runId;
}

/**
 * Operator approval (channel ui|cli only — NO MCP tool reaches this).
 * @param {import("better-sqlite3").Database} db
 * @param {{ runId: number, channel: "ui" | "cli", approverRef: string, expectedContractHash: string, expectedPlanHash: string }} input
 */
export function approveRun(
	db,
	{ runId, channel, approverRef, expectedContractHash, expectedPlanHash },
) {
	const run = getRun(db, runId);
	if (run === undefined) throw new Error("chain run not found");
	if (run.status !== "pending-approval")
		throw new Error(
			`chain run ${runId} is ${run.status}, not pending-approval`,
		);
	if (
		run.contract_hash !== expectedContractHash ||
		run.plan_hash !== expectedPlanHash
	)
		throw new Error("approval-mismatch: hashes do not match the stored plan");
	if (run.expires_at_ms <= Date.now()) {
		db.prepare("UPDATE chain_run SET status = 'expired' WHERE id = ?").run(
			runId,
		);
		throw new Error(`chain run ${runId} expired`);
	}
	db.prepare(
		`UPDATE chain_run SET status = 'approved', approval_channel = @channel,
		 approval_ref = @approverRef, approved_ms = @approvedMs WHERE id = @runId`,
	).run({
		channel,
		approverRef,
		approvedMs: Date.now(),
		runId,
	});
	return getRun(db, runId);
}

/**
 * The WRITE-AHEAD intent transaction: step → intent, budget charge and the
 * send-intent audit commit in ONE transaction BEFORE any socket. A crash
 * after this commit leaves the step at `intent` (reconciled to `unknown` on
 * the next run) with the intent audit as evidence.
 * @param {import("better-sqlite3").Database} db
 * @param {{ runId: number, stepRowId: number, charge: { sends: number, write: number, probe: number }, auditEntry: import("../store/repo.js").AuditEntry }} input
 */
export function commitSendIntent(db, { runId, stepRowId, charge, auditEntry }) {
	db.transaction(() => {
		db.prepare(
			"UPDATE chain_step SET status = 'intent', intent_ms = ? WHERE id = ?",
		).run(Date.now(), stepRowId);
		db.prepare(
			`UPDATE chain_run SET sends_used = sends_used + @sends,
			 write_used = write_used + @write, probe_used = probe_used + @probe
			 WHERE id = @runId`,
		).run({
			sends: charge.sends,
			write: charge.write,
			probe: charge.probe,
			runId,
		});
		db.prepare(
			`UPDATE chain_run SET status = 'running'
			 WHERE id = @runId AND status IN ('approved', 'running')`,
		).run({ runId });
		addAuditEntry(db, auditEntry);
	})();
}

/**
 * Terminal commit for one step: result + flow id + audit in one transaction.
 * @param {import("better-sqlite3").Database} db
 * @param {{ stepRowId: number, status: string, resultJson: string | null, flowId: number | null, error: string | null, auditEntry: import("../store/repo.js").AuditEntry }} input
 */
export function commitStepTerminal(
	db,
	{ stepRowId, status, resultJson, flowId, error, auditEntry },
) {
	db.transaction(() => {
		db.prepare(
			`UPDATE chain_step SET status = @status, result_json = @resultJson,
			 flow_id = @flowId, error = @error, terminal_ms = @terminalMs WHERE id = @stepRowId`,
		).run({
			status,
			resultJson,
			flowId,
			error,
			terminalMs: Date.now(),
			stepRowId,
		});
		addAuditEntry(db, auditEntry);
	})();
}

/**
 * Marks one step unknown + the run needs-resolution (crash recovery), or
 * applies the operator's resolution of an unknown step.
 * @param {import("better-sqlite3").Database} db
 * @param {{ runId: number, stepRowId: number, status: "unknown" | "aborted" | "failed" | "complete", error?: string, auditEntry?: import("../store/repo.js").AuditEntry }} input
 */
export function markStepUnknown(
	db,
	{ runId, stepRowId, status, error, auditEntry },
) {
	db.transaction(() => {
		db.prepare(
			"UPDATE chain_step SET status = @status, error = @error WHERE id = @stepRowId",
		).run({ status, error: error ?? null, stepRowId });
		db.prepare(
			"UPDATE chain_run SET status = 'needs-resolution' WHERE id = ?",
		).run(runId);
		if (auditEntry !== undefined) addAuditEntry(db, auditEntry);
	})();
}

/**
 * Reconciles steps left at `intent` by a crash: they become `unknown` and
 * the run enters needs-resolution until the operator resolves them.
 * @param {import("better-sqlite3").Database} db
 * @param {number} runId
 * @returns {number} reconciled steps
 */
export function reconcileCrashedSteps(db, runId) {
	const orphaned = /** @type {Array<{ id: number, step_id: string }>} */ (
		db
			.prepare(
				"SELECT id, step_id FROM chain_step WHERE run_id = ? AND status = 'intent'",
			)
			.all(runId)
	);
	if (orphaned.length === 0) return 0;
	db.transaction(() => {
		for (const step of orphaned) {
			db.prepare(
				"UPDATE chain_step SET status = 'unknown', error = 'engine died between intent and terminal commit' WHERE id = ?",
			).run(step.id);
		}
		db.prepare(
			"UPDATE chain_run SET status = 'needs-resolution' WHERE id = ?",
		).run(runId);
	})();
	return orphaned.length;
}
