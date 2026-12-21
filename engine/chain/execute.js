// Stage 4.3 — the chain runner, engine-owned inside `bc serve`. Per step:
// validate → WRITE-AHEAD intent (step + budget charge + send-intent audit in
// ONE transaction) → network → terminal commit. No background daemon: the
// runner executes synchronously within the tool call, checks cancellation and
// expiry between steps, and never duplicates steps on resume. A crash after
// the intent commit leaves the step at `intent`, reconciled to `unknown` with
// the run in `needs-resolution` until the operator resolves it.
import { createExecutionContext } from "../pipeline/execution.js";
import { sendRaw } from "../pipeline/sender.js";
import { addAuditEntry } from "../store/repo.js";
import { ContractRefusal, contractHash, gateRequest } from "./contract.js";
import { labVerdict, resolveAndPin } from "./net_class.js";
import { executeNonSendStep, stepAudit } from "./steps.js";
import {
	commitSendIntent,
	commitStepTerminal,
	getRun,
	getSteps,
	reconcileCrashedSteps,
} from "./store.js";

/**
 * Runs one approved chain. Resume-safe: steps already terminal are skipped,
 * never duplicated.
 * @param {import("better-sqlite3").Database} db
 * @param {import("../store/blobs.js").BlobStore | null} blobStore
 * @param {{ runId: number, hooks?: import("../pipeline/hooks.js").HookRegistry }} input
 */
export async function runChain(db, blobStore, { runId, hooks }) {
	const reconciled = reconcileCrashedSteps(db, runId);
	if (reconciled > 0) {
		throw new Error(
			`needs-resolution: ${reconciled} step(s) left unknown by a crashed run — resolve them before resuming`,
		);
	}
	const run = getRun(db, runId);
	if (run === undefined) throw new Error("chain run not found");
	// a cancelled/expired/denied run reports its state idempotently — nothing
	// in flight, nothing executed
	if (["cancelled", "expired", "denied"].includes(run.status))
		return getChainResult(db, runId);
	if (!["approved", "running"].includes(run.status))
		throw new Error(`chain run ${runId} is ${run.status}, cannot run`);
	if (run.expires_at_ms <= Date.now()) {
		db.prepare("UPDATE chain_run SET status = 'expired' WHERE id = ?").run(
			runId,
		);
		throw new Error(`chain run ${runId} expired`);
	}
	const contract = /** @type {Record<string, any>} */ (
		JSON.parse(run.contract_json)
	);
	const steps = getSteps(db, runId);
	const execution = createExecutionContext({
		actor: "agent",
		source: "chain",
		maxRequests: contract.max_sends,
	});
	/** @type {{ hooks?: import("../pipeline/hooks.js").HookRegistry, execution: import("../pipeline/execution.js").ExecutionContext }} */
	const ctx = {
		execution,
		...(hooks === undefined ? {} : { hooks }),
	};
	const startedAt = Date.now();
	let stopped = "";
	for (const stepRow of steps) {
		if (stepRow.status !== "pending") continue; // resume: no duplicate steps
		const fresh = getRun(db, runId);
		if (fresh?.status === "cancelled") {
			stopped = "cancelled";
			break;
		}
		if (Date.now() > (fresh?.expires_at_ms ?? 0)) {
			db.prepare("UPDATE chain_run SET status = 'expired' WHERE id = ?").run(
				runId,
			);
			stopped = "expired";
			break;
		}
		if (Date.now() - startedAt > contract.max_wall_ms) {
			stopped = "wall-clock budget exhausted";
			break;
		}
		if (stepRow.kind === "send") {
			await sendStep(db, blobStore, contract, runId, stepRow, ctx);
		} else {
			const params = /** @type {Record<string, any>} */ (
				JSON.parse(stepRow.params_json)
			);
			const outcome = await executeNonSendStep(
				db,
				blobStore,
				runId,
				stepRow,
				params,
			);
			commitStepTerminal(db, {
				stepRowId: stepRow.id,
				status: outcome.status,
				resultJson: outcome.resultJson,
				flowId: outcome.flowId,
				error: outcome.error,
				auditEntry: stepAudit(
					runId,
					String(stepRow.step_id),
					"chain-step-result",
					outcome.auditExtra,
				),
			});
		}
	}
	const after = getRun(db, runId);
	const stepsAfter = getSteps(db, runId);
	const allTerminal = stepsAfter.every((step) =>
		["complete", "failed", "aborted", "refused", "unknown"].includes(
			step.status,
		),
	);
	if (stopped === "" && allTerminal && after?.status === "running") {
		db.prepare("UPDATE chain_run SET status = 'completed' WHERE id = ?").run(
			runId,
		);
	}
	return getChainResult(db, runId);
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {number} runId
 */
function getChainResult(db, runId) {
	const run = /** @type {Record<string, any>} */ (getRun(db, runId));
	const steps = getSteps(db, runId);
	return {
		run_id: runId,
		status: run.status,
		sends_used: run.sends_used,
		write_used: run.write_used,
		probe_used: run.probe_used,
		steps: steps.map((step) => ({
			step_id: step.step_id,
			kind: step.kind,
			status: step.status,
			flow_id: step.flow_id,
			error: step.error,
		})),
	};
}

/**
 * The send path: Host pinned to the contract origin → gate → lab check →
 * WRITE-AHEAD intent (budgets charged, send-intent audit) → sendRaw →
 * terminal. Refusals never open a socket and are audited `chain-refused`.
 * @param {import("better-sqlite3").Database} db
 * @param {import("../store/blobs.js").BlobStore | null} blobStore
 * @param {Record<string, any>} contract
 * @param {number} runId
 * @param {Record<string, any>} stepRow
 * @param {{ hooks?: import("../pipeline/hooks.js").HookRegistry, execution: import("../pipeline/execution.js").ExecutionContext }} ctx
 */
async function sendStep(db, blobStore, contract, runId, stepRow, ctx) {
	const stepId = String(stepRow.step_id);
	const params = /** @type {Record<string, any>} */ (
		JSON.parse(stepRow.params_json)
	);
	const raw = requestBytes(db, runId, params);
	const text = raw.toString("latin1");
	const requestLine = /^([A-Za-z]+)[ \t]+(\S+)/.exec(text);
	if (requestLine === null)
		throw new Error("send step: cannot parse the request line");
	const method = requestLine[1] ?? "";
	const target = requestLine[2] ?? "/";
	if (!target.startsWith("/"))
		throw new Error(
			"send step: the contract pins an origin — origin-form targets only",
		);
	const pinnedOrigin = new URL(contract.target);
	const head = text.split("\r\n\r\n")[0] ?? "";
	const hostHeader = /^host:[ \t]*(.+)$/im.exec(head)?.[1]?.trim() ?? "";

	/** @param {string} code @param {string} detail */
	const refuse = (code, detail) => {
		addAuditEntry(db, {
			actor: "agent",
			action: "chain-refused",
			params: JSON.stringify({ run_id: runId, step_id: stepId, code, detail }),
			resultSummary: `chain-refused ${code}`,
		});
		commitStepTerminal(db, {
			stepRowId: stepRow.id,
			status: "refused",
			resultJson: null,
			flowId: null,
			error: `${code}: ${detail}`,
			auditEntry: stepAudit(runId, stepId, "chain-step-result", {
				refused: code,
			}),
		});
	};

	// The contract pins the origin: the request's Host must resolve to it.
	if (hostHeader !== pinnedOrigin.host) {
		refuse(
			"target-outside-contract",
			`Host "${hostHeader}" does not match the contract origin "${pinnedOrigin.host}"`,
		);
		return;
	}
	try {
		gateRequest(contract, {
			method,
			pathWithQuery: target,
			probe: params.probe === true,
		});
	} catch (error) {
		const code = error instanceof ContractRefusal ? error.code : "gate-error";
		refuse(code, error instanceof Error ? error.message : String(error));
		return;
	}
	// Lab mode: resolve, pin the address, classify — metadata/link-local are
	// always denied, unknown addresses never pass.
	if (contract.mode === "lab") {
		const resolved = await resolveAndPin(pinnedOrigin.hostname);
		const verdict = labVerdict(resolved, contract.lab_targets ?? []);
		if (!verdict.allowed) {
			refuse(
				"lab-target-refused",
				`${pinnedOrigin.hostname} — ${resolved.address}: ${verdict.reason}`,
			);
			return;
		}
	}
	if ((getRun(db, runId)?.sends_used ?? 0) >= contract.max_sends) {
		refuse("send-budget", `run budget exhausted (${contract.max_sends})`);
		return;
	}
	const isWrite = ["POST", "PUT", "PATCH", "DELETE"].includes(method);
	commitSendIntent(db, {
		runId,
		stepRowId: stepRow.id,
		charge: {
			sends: 1,
			write: isWrite ? 1 : 0,
			probe: params.probe === true ? 1 : 0,
		},
		auditEntry: stepAudit(runId, stepId, "chain-send-intent", {
			method,
			path: target,
			contract_hash: contractHash(contract),
		}),
	});
	const result = await sendRaw({
		db,
		blobStore,
		raw,
		source: "chain",
		scheme: pinnedOrigin.protocol === "https:" ? "https" : "http",
		port: Number(pinnedOrigin.port),
		execution: ctx.execution,
		...(ctx.hooks === undefined ? {} : { hooks: ctx.hooks }),
	});
	commitStepTerminal(db, {
		stepRowId: stepRow.id,
		status: "complete",
		resultJson: JSON.stringify({
			status: result.status,
			flow_id: result.flowId,
			hops: result.hops.length,
		}),
		flowId: result.flowId,
		error: null,
		auditEntry: stepAudit(runId, stepId, "chain-step-result", {
			status: result.status,
			flow_id: result.flowId,
		}),
	});
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {number} runId
 * @param {Record<string, any>} params
 */
function requestBytes(db, runId, params) {
	if (typeof params.request_b64 === "string")
		return Buffer.from(params.request_b64, "base64");
	const deriveRef = params.derive_ref;
	const step = getSteps(db, runId).find((entry) => entry.step_id === deriveRef);
	if (step === undefined || step.result_json === null)
		throw new Error(
			`send step: derive_ref "${String(deriveRef)}" has no materialized bytes`,
		);
	const materialized = JSON.parse(step.result_json);
	return Buffer.from(String(materialized.request_b64), "base64");
}
