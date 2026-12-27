// Phase 4.1 Stage 4.1.2 — extension discovery, read-only over the registry.
//
// The agent can see WHAT is installed and WHAT each extension is allowed to
// do (the capability manifest), so it can plan capability use inside a
// contract. It can never mutate the registry: install/enable/disable/remove
// are operator CLI/REST only (PLAN.phase4.md I-35). Both tools read the
// project database, so they answer in every launch mode (I-31) — the
// registry is local operator state, not engine runtime.
import { z } from "zod";
import { getExtension, listExtensions } from "../extension/index.js";
import {
	extensionManifestView,
	serializeExtension,
} from "../extension/serialize.js";
import { errorResult, jsonResult } from "./mcp_result.js";

/**
 * @param {import("@modelcontextprotocol/sdk/server/mcp.js").McpServer} server
 * @param {{ db: import("better-sqlite3").Database }} deps
 */
export function registerExtensionTools(server, { db }) {
	server.registerTool(
		"list_extensions",
		{
			title: "List extensions",
			description:
				"List the operator-installed extensions with their capability summaries (id, version, enabled, declared tools, network class, budgets, signature status). Read-only: the registry has no MCP mutation tool — install/enable/disable/remove are operator CLI/REST only.",
			inputSchema: {},
		},
		async () =>
			jsonResult({ extensions: listExtensions(db).map(serializeExtension) }),
	);

	server.registerTool(
		"get_extension_manifest",
		{
			title: "Get an extension manifest",
			description:
				"Read one installed extension's full extension-manifest@1 document: the declared tool allowlist, network class, and budgets that bound invoke_extension, plus its signature status and integrity hashes. Read-only.",
			inputSchema: {
				extension_id: z.string().min(1).max(64),
			},
		},
		async ({ extension_id }) => {
			const row = getExtension(db, extension_id);
			if (row === undefined) {
				return errorResult(
					`unknown-extension: no extension id "${extension_id}"`,
				);
			}
			return jsonResult(extensionManifestView(row));
		},
	);
}
