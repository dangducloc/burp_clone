// Stage 2.6 — the verdict rule catalog, read-only over deterministic rules.
// There is deliberately NO MCP tool that records or promotes verdicts:
// `confirmed`/`fixed` come only from rule evaluation (REST/engine, Stage 4
// chain steps) or an audited operator override — an agent cannot mint
// conclusions.

import { listVerdictRules } from "../cases/rules.js";
import { jsonResult } from "./mcp_result.js";

/**
 * @param {import("@modelcontextprotocol/sdk/server/mcp.js").McpServer} server
 */
export function registerVerdictTools(server) {
	server.registerTool(
		"list_verdict_rules",
		{
			title: "List verdict rules",
			description:
				"List the deterministic, versioned verdict rules that can confirm or mark fixed. Read-only: no network, no budget. Rule evaluation itself is engine/operator-only (REST POST /v1/cases/:id/evaluate or Stage 4 chain steps) — an agent can see the rules but cannot run them or override a conclusion.",
			inputSchema: {},
		},
		async () => jsonResult({ rules: listVerdictRules() }),
	);
}
