import http from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createMcpServer } from "../engine/api/mcp_server.js";
import { sendRaw } from "../engine/pipeline/sender.js";
import { openDb } from "../engine/store/repo.js";

/** @type {http.Server | null} */
let origin = null;
/** @type {import("better-sqlite3").Database} */
let db = /** @type {any} */ (undefined);
let originPort = 0;

beforeEach(async () => {
	const server = http.createServer((_req, res) => {
		res.writeHead(200, { "content-type": "text/plain", "content-length": 10 });
		res.end("vulnerable");
	});
	origin = server;
	await new Promise((resolve) =>
		server.listen(0, "127.0.0.1", () => resolve(undefined)),
	);
	originPort = /** @type {import("node:net").AddressInfo} */ (server.address())
		.port;
	db = openDb(":memory:");
	db.prepare(
		"INSERT INTO scope_rule (kind, host_regex, enabled) VALUES ('include', '^127\\.0\\.0\\.1$', 1)",
	).run();
});

afterEach(async () => {
	db?.close();
	if (origin !== null) {
		origin.closeAllConnections?.();
		await new Promise((resolve) => origin?.close(resolve));
	}
	origin = null;
	db = /** @type {any} */ (undefined);
});

async function makeClient() {
	const server = createMcpServer({ db, blobStore: null });
	const client = new Client({ name: "cases-test", version: "0.0.0" });
	const [clientT, serverT] = InMemoryTransport.createLinkedPair();
	await server.connect(serverT);
	await client.connect(clientT);
	return client;
}

/**
 * @param {Client} client
 * @param {string} name
 * @param {Record<string, unknown>} args
 */
async function call(client, name, args) {
	const result = await client.callTool({ name, arguments: args });
	const text =
		/** @type {{ content: Array<{ text?: string }> }} */ (result).content[0]
			.text ?? "";
	return {
		text,
		json: result.isError === true ? null : JSON.parse(text),
		isError: result.isError === true,
	};
}

describe("Case Files MCP tools", () => {
	it("creates, attaches, retests, and exports through guarded tools", async () => {
		const client = await makeClient();
		const raw = Buffer.from(
			`GET /case HTTP/1.1\r\nHost: 127.0.0.1:${originPort}\r\nConnection: close\r\n\r\n`,
			"latin1",
		);
		const baseline = await sendRaw({
			scheme: "http",
			db,
			blobStore: null,
			raw,
			source: "agent",
			port: originPort,
		});
		const created = await call(client, "create_case", {
			title: "MCP case",
			summary: "tool workflow",
			baseline_flow_id: baseline.flowId,
		});
		expect(created.isError).toBe(false);
		expect(created.json.evidence).toHaveLength(1);
		const caseId = created.json.investigation.id;

		const detail = await call(client, "get_case", { case_id: caseId });
		expect(detail.json.evidence[0].role).toBe("baseline");

		const retest = await call(client, "record_retest", {
			case_id: caseId,
			baseline_flow_id: baseline.flowId,
			raw_b64: raw.toString("base64"),
			port: originPort,
			verdict: "vulnerable",
		});
		expect(retest.isError).toBe(false);
		expect(retest.json.comparison.equal).toBe(true);
		expect(retest.json.case.investigation.status).toBe("retested");

		const exported = await call(client, "export_case", { case_id: caseId });
		expect(exported.json.markdown).toContain("equal=true");
		expect(exported.json.markdown).not.toContain("topsecret");
		await client.close();
	});

	it("refuses out-of-scope retests and unknown evidence", async () => {
		const client = await makeClient();
		const baseline = await sendRaw({
			scheme: "http",
			db,
			blobStore: null,
			raw: Buffer.from(
				`GET /case HTTP/1.1\r\nHost: 127.0.0.1:${originPort}\r\nConnection: close\r\n\r\n`,
				"latin1",
			),
			source: "agent",
			port: originPort,
		});
		const created = await call(client, "create_case", {
			title: "Guarded case",
			baseline_flow_id: baseline.flowId,
		});
		const caseId = created.json.investigation.id;
		const retest = await call(client, "record_retest", {
			case_id: caseId,
			baseline_flow_id: baseline.flowId,
			raw_b64: Buffer.from(
				"GET / HTTP/1.1\r\nHost: outside.example\r\n\r\n",
			).toString("base64"),
			verdict: "fixed",
		});
		expect(retest.isError).toBe(true);
		expect(retest.text).toContain("out-of-scope");
		const missing = await call(client, "attach_evidence", {
			case_id: caseId,
			kind: "flow",
			evidence_id: 999999,
			role: "proof",
		});
		expect(missing.isError).toBe(true);
		expect(missing.text).toContain("evidence not found");
		const detail = await call(client, "get_case", { case_id: caseId });
		expect(detail.json.evidence).toHaveLength(1);
		await client.close();
	});
});
