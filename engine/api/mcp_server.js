import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { HookRegistry } from "../pipeline/hooks.js";
import { engineGate } from "./capability.js";
import { registerCodeModeTools } from "./code_mode/index.js";
import { createMirrorClient } from "./code_mode/mirror.js";
import { registerActiveTools } from "./mcp_tools_active.js";
import { registerAuthzTools } from "./mcp_tools_authz.js";
import { registerCaseTools } from "./mcp_tools_cases.js";
import { registerChainTools } from "./mcp_tools_chain.js";
import { registerDiscoveryTools } from "./mcp_tools_discovery.js";
import { registerExtensionTools } from "./mcp_tools_extensions.js";
import { registerExtensionInvokeTool } from "./mcp_tools_invoke.js";
import { registerMutateTools } from "./mcp_tools_mutate.js";
import { registerPocTools } from "./mcp_tools_poc.js";
import { registerReadTools } from "./mcp_tools_read.js";
import { registerRoleTools } from "./mcp_tools_roles.js";
import { registerSpaTools } from "./mcp_tools_spa.js";
import { registerVerdictTools } from "./mcp_tools_verdict.js";

/**
 * MCP server (M12): the same tool set an external MCP client gets —
 * works without the chatbot, exactly like PLAN.md asks. Tool schemas are
 * zod definitions in the same style as the REST API (ADR-4); anything that
 * sends traffic goes through the shared sender, so the ADR-9 tier-2 scope
 * hard block and the audit log apply identically. The tool registrations
 * live in ./mcp_tools_read.js, ./mcp_tools_active.js, ./mcp_tools_poc.js,
 * ./mcp_tools_mutate.js and ./mcp_tools_discovery.js (the 400-line rule);
 * this file is the entry point and the stdio transport.
 *
 * Code mode (docs/code-mode.md) adds run_code + get_code_api: a script
 * sandbox whose facade calls are answered by a mirror instance of this very
 * server (created with withCodeMode: false, so the mirror carries exactly
 * the guarded tool set and no recursion).
 *
 * Transport: stdio (MCP standard). Run with `bc mcp` and point the client's
 * config at `node engine/bin/bc.js mcp --db data/proxy.sqlite`.
 *
 * @typedef {Object} McpOptions
 * @property {import("better-sqlite3").Database} db
 * @property {import("../store/blobs.js").BlobStore | null} [blobStore]
 * @property {Partial<import("./code_mode/runtime.js").CodeModeCaps>} [codeMode]
 * @property {import("../pipeline/hooks.js").HookRegistry} [hooks]
 * @property {(input: { targetUrl: string, maxPages: number, maxRequests: number, timeoutMs: number, caseId?: number, actor: "user" | "agent" }) => Promise<unknown>} [discovery]
 * @property {boolean} [standalone] - no live engine (Stage 0.6): the same
 *   tool list is served, but engine tools answer typed
 *   `capability-unavailable` errors; this process never sends
 */

/**
 * @param {McpOptions} opts
 * @param {{ withCodeMode?: boolean, withExtensionInvoke?: boolean }} [inner]
 *   the mirror server omits code mode and extension invocation; external
 *   callers never pass this
 * @returns {McpServer}
 */
export function createMcpServer(opts, inner = {}) {
	const db = opts.db;
	const blobStore = opts.blobStore ?? null;
	const hooks = opts.hooks ?? new HookRegistry({ db });
	// Stage 0.6: standalone serves the full tool list, but the engine tools
	// refuse with a typed capability error instead of opening sockets
	const gate = engineGate(opts.standalone === true);
	const server = new McpServer({ name: "burpclone", version: "0.1.0" });
	registerReadTools(server, { db, blobStore });
	registerActiveTools(server, { db, blobStore, hooks, gate });
	registerPocTools(server, { db, blobStore });
	registerMutateTools(server, { db, blobStore });
	registerDiscoveryTools(server, { db, blobStore });
	registerCaseTools(server, { db, blobStore, hooks });
	registerChainTools(server, { db, blobStore, hooks });
	registerAuthzTools(server, { db, blobStore, hooks, gate });
	registerRoleTools(server, { db });
	registerExtensionTools(server, { db });
	registerVerdictTools(server);
	registerSpaTools(server, { discovery: opts.discovery, gate });
	// the extension invocation tool needs a mirror of the real tool handlers;
	// the mirror itself must never carry it (a child that spawns children
	// would break the one-run budget model)
	if (inner.withExtensionInvoke !== false) {
		const mirror = createMirrorClient({ db, blobStore });
		registerExtensionInvokeTool(server, {
			db,
			gate,
			callTool: async (name, args) => {
				const client = await mirror;
				const res = await client.callTool({ name, arguments: args });
				const text =
					/** @type {{ content?: Array<{ text?: string }> }} */ (res)
						.content?.[0]?.text ?? "";
				return { text, isError: res.isError === true };
			},
		});
	}
	if (inner.withCodeMode !== false) {
		registerCodeModeTools(server, {
			db,
			blobStore,
			codeMode: opts.codeMode,
		});
	}
	return server;
}

/**
 * Connects the MCP server over stdio and waits for the transport to close.
 * @param {McpOptions} opts
 */
export async function runMcpServer(opts) {
	const server = createMcpServer(opts);
	const transport = new StdioServerTransport();
	await server.connect(transport);
	// stdio stays open for the lifetime of the client session. The transport
	// only closes when it is asked to, and nothing asks it to: the client
	// going away shows up as EOF on stdin. Without this the promise below
	// never settles and Node exits with "unsettled top-level await" (code 13).
	await new Promise((resolve) => {
		const previousOnClose = transport.onclose;
		transport.onclose = () => {
			previousOnClose?.();
			resolve(undefined);
		};
		const onEnd = () => {
			void transport.close();
		};
		if (process.stdin.readableEnded) {
			onEnd();
			return;
		}
		process.stdin.once("end", onEnd);
	});
}
