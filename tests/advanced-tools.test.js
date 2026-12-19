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
	const server = http.createServer((req, res) => {
		const auth = req.headers.authorization ?? "";
		const body = auth === "Bearer admin" ? "admin" : "denied";
		res.writeHead(auth === "Bearer admin" ? 200 : 403, {
			"content-type": "text/plain",
			"content-length": String(body.length),
		});
		res.end(body);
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

/**
 * @param {{ discovery?: (input: any) => Promise<unknown> }} [opts]
 */
async function makeClient(opts = {}) {
	const server = createMcpServer({ db, blobStore: null, ...opts });
	const client = new Client({ name: "advanced-tools", version: "0.0.0" });
	const [clientT, serverT] = InMemoryTransport.createLinkedPair();
	await server.connect(serverT);
	await client.connect(clientT);
	return client;
}

/** @param {Client} client @param {string} name @param {Record<string, unknown>} args */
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

describe("advanced MCP tools", () => {
	it("runs a bounded authorization matrix and hides credentials", async () => {
		const client = await makeClient();
		const raw = Buffer.from(
			`GET /admin HTTP/1.1\r\nHost: 127.0.0.1:${originPort}\r\nAuthorization: Bearer admin\r\nConnection: close\r\n\r\n`,
			"latin1",
		);
		const baseline = await sendRaw({
			scheme: "http",
			db,
			blobStore: null,
			raw,
			source: "repeater",
			port: originPort,
		});
		const result = await call(client, "run_authz_matrix", {
			baseline_flow_id: baseline.flowId,
			roles: [{ name: "admin", headers: { Authorization: "Bearer admin" } }],
		});
		expect(result.isError).toBe(false);
		expect(result.json.runs).toHaveLength(2);
		expect(result.json.runs[0]).toMatchObject({
			role: "anonymous",
			status: 403,
			divergent: true,
		});
		expect(result.json.runs[1]).toMatchObject({
			role: "admin",
			status: 200,
			divergent: false,
		});
		expect(result.text).not.toContain("Bearer");
		await client.close();
	});

	it("delegates SPA discovery and fails closed without a browser capability", async () => {
		/** @type {any[]} */
		const seen = [];
		const client = await makeClient({
			discovery: async (input) => {
				seen.push(input);
				return { pages: ["http://app.local/"], requests_allowed: 0 };
			},
		});
		const result = await call(client, "discover_spa", {
			target_url: "http://app.local/",
			max_pages: 1,
			max_requests: 5,
		});
		expect(result.isError).toBe(false);
		expect(result.json.pages).toEqual(["http://app.local/"]);
		expect(seen[0]).toMatchObject({
			actor: "agent",
			maxPages: 1,
			maxRequests: 5,
		});
		await client.close();

		const unavailable = await makeClient();
		const missing = await call(unavailable, "discover_spa", {
			target_url: "http://app.local/",
		});
		expect(missing.isError).toBe(true);
		// Stage 0.6: a typed capability error naming the prerequisite, not the
		// legacy bare `discovery-not-configured` string
		expect(JSON.parse(missing.text)).toMatchObject({
			code: "capability-unavailable",
			prerequisite: "run bc serve",
		});
		await unavailable.close();
	});
});
