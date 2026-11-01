import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { createMcpServer } from "../engine/api/mcp_server.js";
import { openDb } from "../engine/store/repo.js";

/**
 * Extracts the text of the first content block from a tool result.
 * @param {unknown} res
 * @returns {string}
 */
function resultText(res) {
	const first = /** @type {{ content: Array<{ text?: string }> }} */ (res)
		.content[0];
	return first.text ?? "";
}

async function makeClient() {
	const db = openDb(":memory:");
	db.prepare(
		`INSERT INTO scope_rule (kind, host_regex, path_regex, enabled, note)
		 VALUES ('include', 'lab', NULL, 1, 'test lab')`,
	).run();
	const server = createMcpServer({ db, blobStore: null });
	const clientSide = new Client({ name: "test", version: "0.0.0" });
	const [clientT, serverT] = InMemoryTransport.createLinkedPair();
	await server.connect(serverT);
	await clientSide.connect(clientT);
	return { client: clientSide, db };
}

describe("MCP server", () => {
	it("exposes the shared tool set", async () => {
		const { client: c } = await makeClient();
		const { tools } = await c.listTools();
		const names = tools.map((t) => t.name).sort();
		expect(names).toContain("list_flows");
		expect(names).toContain("send_request");
		expect(names).toContain("run_passive_scan");
		expect(names).toContain("export_request");
		expect(names).toContain("get_sitemap");
		await c.close();
	});

	it("list_flows returns metadata without wire bytes", async () => {
		const { client: c, db } = await makeClient();
		db.prepare(
			`INSERT INTO flow (ts_ms, source, state, fidelity, in_scope, scheme, host, port, method, target, req_head, req_body, req_body_ref, req_body_len, req_body_seen, req_body_truncated, res_head, res_body, res_body_ref, res_body_len, res_body_seen, res_body_truncated, tls_info, tags, notes, parent_flow_id)
			 VALUES (1, 'proxy', 'complete', 'raw', 1, 'http', 'lab', 80, 'GET', '/', x'474554202f20485454502f312e310d0a486f73743a206c61620d0a0d0a', NULL, NULL, 0, NULL, 0, NULL, NULL, NULL, 0, NULL, 0, NULL, '[]', '', NULL)`,
		).run();
		const res = await c.callTool({ name: "list_flows", arguments: {} });
		const text = resultText(res);
		const flows = JSON.parse(text);
		expect(flows).toHaveLength(1);
		expect(flows[0].host).toBe("lab");
		expect(flows[0].req_head).toBeUndefined();
		await c.close();
	});

	it("send_request reports scope rejection from the engine", async () => {
		const { client: c } = await makeClient();
		// lab.test is not covered by the include rule (host_regex 'lab' anchors
		// as a substring, so use a clearly different host)
		const req = Buffer.from("GET / HTTP/1.1\r\nHost: evil.test\r\n\r\n");
		const res = await c.callTool({
			name: "send_request",
			arguments: {
				request_b64: req.toString("base64"),
				scheme: "http",
			},
		});
		expect(res.isError).toBe(true);
		const text = resultText(res);
		expect(text.startsWith("out-of-scope")).toBe(true);
		await c.close();
	});
});
