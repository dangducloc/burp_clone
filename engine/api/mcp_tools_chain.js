// Stage 4.4 — the agent-facing chain tools: plan_chain, run_chain, get_chain,
// cancel_chain, verify_chain. There is deliberately NO approve/deny/resolve
// tool (I-32): approval binds contract+plan hashes and lives behind the
// operator UI/CLI only — an agent plans and runs, it never grants itself
// authority.
import { z } from "zod";
import { runChain } from "../chain/execute.js";
import {
	cancelChain,
	getChain,
	planChain,
	verifyChain,
} from "../chain/service.js";
import { errorResult, jsonResult } from "./mcp_result.js";

/**
 * @param {import("@modelcontextprotocol/sdk/server/mcp.js").McpServer} server
 * @param {{ db: import("better-sqlite3").Database, blobStore: import("../store/blobs.js").BlobStore | null, hooks?: import("../pipeline/hooks.js").HookRegistry }} ctx
 */
export function registerChainTools(server, { db, blobStore, hooks }) {
	server.registerTool(
		"plan_chain",
		{
			title: "Plan a contract-bound chain",
			description:
				"Submit a run contract (target origin, read/write/probe allowlists, deny routes, budgets, expiry) and a typed plan for OPERATOR APPROVAL. Nothing sends: the run sits at pending-approval until the operator approves the exact contract hash + plan hash via the UI/CLI. Positive write/probe budgets require explicit operator acknowledgement at approval time.",
			inputSchema: {
				contract: z.record(z.string(), z.unknown()),
				plan: z.unknown(),
			},
		},
		async ({ contract, plan }) => {
			try {
				return jsonResult(planChain(db, { contract, plan, actor: "agent" }));
			} catch (err) {
				return errorResult(err instanceof Error ? err.message : String(err));
			}
		},
	);

	server.registerTool(
		"run_chain",
		{
			title: "Run an approved chain",
			description:
				"Execute an APPROVED chain run. Refuses pending-approval/approval-mismatch/expired runs. Per step: write-ahead intent (budget charged, send-intent audited) → network through the shared sender → terminal commit. Out-of-contract sends are refused before any socket and audited. Crash mid-step leaves the run in needs-resolution until the OPERATOR resolves it — never auto-retried.",
			inputSchema: {
				run_id: z.number().int().positive(),
			},
		},
		async ({ run_id }) => {
			try {
				const result = await runChain(db, blobStore, {
					runId: run_id,
					...(hooks === undefined ? {} : { hooks }),
				});
				return jsonResult(result);
			} catch (err) {
				return errorResult(err instanceof Error ? err.message : String(err));
			}
		},
	);

	server.registerTool(
		"get_chain",
		{
			title: "Inspect a chain run",
			description:
				"Read one chain run: status, contract (allowlists/budgets), every step with its state, flow links and errors. Read-only.",
			inputSchema: { run_id: z.number().int().positive() },
		},
		async ({ run_id }) => {
			const chain = getChain(db, run_id);
			if (chain === undefined) return errorResult("chain run not found");
			return jsonResult(chain);
		},
	);

	server.registerTool(
		"cancel_chain",
		{
			title: "Cancel a chain run",
			description:
				"Request cancellation of a run. The runner stops between steps; steps already in flight finish their terminal commit. Cancellation is audited. Only the operator can lift authority — cancelling is safe, approving is not.",
			inputSchema: { run_id: z.number().int().positive() },
		},
		async ({ run_id }) => {
			try {
				const run = cancelChain(db, { runId: run_id, actor: "agent" });
				return jsonResult({ run_id, status: run?.status });
			} catch (err) {
				return errorResult(err instanceof Error ? err.message : String(err));
			}
		},
	);

	server.registerTool(
		"verify_chain",
		{
			title: "Verify a chain run",
			description:
				"Verify a run's integrity: contract/plan hashes recompute and every send step carries its write-ahead intent audit. Read-only.",
			inputSchema: { run_id: z.number().int().positive() },
		},
		async ({ run_id }) => {
			try {
				return jsonResult(verifyChain(db, run_id));
			} catch (err) {
				return errorResult(err instanceof Error ? err.message : String(err));
			}
		},
	);
}
