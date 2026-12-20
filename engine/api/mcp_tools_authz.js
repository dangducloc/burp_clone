// Authorization matrix MCP tool. Explicit operator action is still required:
// the tool sends every run through the shared sender and reports metadata only.
import { z } from "zod";
import { runAuthzMatrix } from "../authz/manager.js";
import { errorResult, jsonResult } from "./mcp_result.js";

/** @param {import("@modelcontextprotocol/sdk/server/mcp.js").McpServer} server @param {{ db: import("better-sqlite3").Database, blobStore: import("../store/blobs.js").BlobStore | null, hooks?: import("../pipeline/hooks.js").HookRegistry, gate?: (tool: string) => { content: Array<{ type: "text", text: string }>, isError: true } | null }} ctx */
export function registerAuthzTools(server, { db, blobStore, hooks, gate }) {
	server.registerTool(
		"run_authz_matrix",
		{
			title: "Run authorization matrix",
			description:
				"Replay one captured request as anonymous and as explicit roles. Sends through the shared sender, compares status/length/response differences, and can attach divergent flows to a case. Credential header values are never returned or stored in evidence.",
			inputSchema: {
				baseline_flow_id: z.number().int().positive(),
				// Stage 1.7: roles are referenced by NAME (configured profiles,
				// `bc roles set`); inline `headers` is the deprecated one-shot
				// mode — accepted with a warning, values never persisted
				roles: z
					.array(
						z.object({
							name: z.string().trim().min(1).max(64),
							headers: z
								.record(z.string().min(1).max(128), z.string().max(8192))
								.optional(),
						}),
					)
					.min(1)
					.max(10),
				case_id: z.number().int().positive().optional(),
				timeout_ms: z.number().int().min(100).max(30000).optional(),
			},
		},
		async ({ baseline_flow_id, roles, case_id, timeout_ms }) => {
			// standalone servers refuse: the matrix replays through the sender
			const refused = gate === undefined ? null : gate("run_authz_matrix");
			if (refused !== null) return refused;
			try {
				return jsonResult(
					await runAuthzMatrix(db, blobStore, {
						baselineFlowId: baseline_flow_id,
						roles,
						...(case_id !== undefined ? { caseId: case_id } : {}),
						actor: "agent",
						timeoutMs: timeout_ms,
						...(hooks === undefined ? {} : { hooks }),
					}),
				);
			} catch (err) {
				return errorResult(err instanceof Error ? err.message : String(err));
			}
		},
	);
}
