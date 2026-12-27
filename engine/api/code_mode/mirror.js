// The mirror server: a second McpServer instance (created without code-mode
// tools, so there is no recursion) that answers run_code facade calls through
// the normal MCP protocol over an in-memory transport.
//
// This is the strongest property of code mode, held by construction: every
// bc.* call is a real tools/call against the real registered handlers — the
// shared sender, the ADR-9 scope block, flow recording and the audit trail
// apply unchanged (ADR-14). A tool registered later is automatically
// available to scripts, and automatically guarded.
//
// The mirror is created per owning MCP server (the caller keeps the promise
// in its closure) — never cached module-wide, or one server's database would
// answer another server's scripts.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../mcp_server.js";

/**
 * @param {{ db: import("better-sqlite3").Database, blobStore: import("../../store/blobs.js").BlobStore | null }} ctx
 * @returns {Promise<InstanceType<typeof Client>>} the mirror client; the
 *   owner caches this promise for its lifetime
 */
export function createMirrorClient(ctx) {
	return (async () => {
		// the mirror carries neither code mode nor extension invocation: a
		// child that could spawn children would break the one-run budget model
		const server = createMcpServer(ctx, {
			withCodeMode: false,
			withExtensionInvoke: false,
		});
		const client = new Client({
			name: "burpclone-code-mode",
			version: "0.1.0",
		});
		const [clientT, serverT] = InMemoryTransport.createLinkedPair();
		await server.connect(serverT);
		await client.connect(clientT);
		return client;
	})();
}
