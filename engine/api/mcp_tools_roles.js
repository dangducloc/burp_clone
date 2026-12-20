// Role-profile MCP tool (Phase 3 Stage 1.7).
//
// list_role_profiles returns NAMES + metadata + non-reversible fingerprints
// only — the credential values stay in the encrypted store and the sender is
// their sole consumer. An agent referencing a role by name in
// run_authz_matrix never handles the value; there is deliberately NO tool
// that reads role values.

import { listRoles } from "../authz/roles.js";
import { jsonResult } from "./mcp_result.js";

/** @param {import("@modelcontextprotocol/sdk/server/mcp.js").McpServer} server @param {{ db: import("better-sqlite3").Database }} ctx */
export function registerRoleTools(server, { db }) {
	server.registerTool(
		"list_role_profiles",
		{
			title: "List role profiles",
			description:
				"List the operator-configured role profiles by name, with header counts and non-reversible fingerprints. Credential values are never exposed — reference a role by name in run_authz_matrix; the engine resolves its headers at send time. Configure roles with `bc roles set <name>` (CLI/UI), not through MCP.",
			inputSchema: {},
		},
		async () => jsonResult({ roles: listRoles(db) }),
	);
}
