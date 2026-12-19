// MCP launch-mode parity (Phase 3 Stage 0.6, invariant I-31).
//
// Every mode exposes the SAME tool list:
//   - the engine-hosted Streamable HTTP endpoint (/v1/mcp behind ADR-27),
//   - the `bc mcp` stdio bridge (in-process, InMemoryTransport on stdio),
//   - standalone `bc mcp` — engine tools answer typed capability errors.
// Plus the engine-discovery rules (multiple-engines, stale records, project
// mismatch) and hostile requests against the HTTP endpoint.

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
	CallToolRequestSchema,
	ElicitRequestSchema,
	ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it } from "vitest";
import { generateApiAuth } from "../engine/api/auth.js";
import { ENGINE_TOOLS as ENGINE_TOOLS_IMPL } from "../engine/api/capability.js";
import { runMcpBridge } from "../engine/api/mcp_bridge.js";
import { selectEngine } from "../engine/api/mcp_discovery.js";
import { createMcpServer } from "../engine/api/mcp_server.js";
import { createApiApp } from "../engine/api/rest.js";
import { writeApiRuntimeState } from "../engine/api/runtime.js";
import { listAuditEntries, listFlows, openDb } from "../engine/store/repo.js";
import { ENGINE_TOOLS, EXPECTED_TOOLS } from "./mcp-expected-tools.js";

/** @type {Array<() => Promise<void>>} */
const cleanups = [];
afterEach(async () => {
	for (const c of cleanups.reverse()) await c();
	cleanups.length = 0;
});

/**
 * A real engine API app — the same one `bc serve` hosts — with an in-memory
 * db and a scope rule for the loopback lab.
 */
async function engineApp() {
	const db = openDb(":memory:");
	seedScope(db);
	const auth = generateApiAuth();
	const app = createApiApp({ db, auth, blobStore: null });
	await app.listen({ port: 0, host: "127.0.0.1" });
	const address = app.server.address();
	const port =
		typeof address === "object" && address !== null ? address.port : 0;
	cleanups.push(async () => {
		await app.close();
		db.close();
	});
	return { app, db, auth, port, url: `http://127.0.0.1:${port}` };
}

/** @param {import("better-sqlite3").Database} db */
function seedScope(db) {
	db.prepare(
		`INSERT INTO scope_rule (kind, host_regex, path_regex, enabled, note)
		 VALUES ('include', '127\\.0\\.0\\.1', NULL, 1, 'test lab')`,
	).run();
}

/**
 * @param {string} url
 * @param {string} credential
 */
async function httpMcpClient(url, credential) {
	const client = new Client({ name: "mode-test", version: "0.0.0" });
	const transport = new StreamableHTTPClientTransport(new URL("/v1/mcp", url), {
		requestInit: { headers: { authorization: `Bearer ${credential}` } },
	});
	await client.connect(transport);
	cleanups.push(async () => {
		await client.close();
	});
	return client;
}

/**
 * A standalone MCP server (Stage 0.6): the full tool list, engine tools gated.
 * @param {import("better-sqlite3").Database} [db]
 */
async function standaloneClient(db = openDb(":memory:")) {
	seedScope(db);
	const server = createMcpServer({ db, blobStore: null, standalone: true });
	const client = new Client({ name: "mode-test", version: "0.0.0" });
	const [clientT, serverT] = InMemoryTransport.createLinkedPair();
	await server.connect(serverT);
	await client.connect(clientT);
	return { client, db };
}

/**
 * Runs the bridge against an engine and returns a stdio-side client.
 * @param {{ url: string, auth: { credential: string }, runtimePort?: number, runtimeDir?: string }} engine
 */
async function bridgeClient(engine) {
	const [clientT, bridgeT] = InMemoryTransport.createLinkedPair();
	const done = runMcpBridge({
		engineUrl: engine.url,
		credential: engine.auth.credential,
		...(engine.runtimePort === undefined
			? {}
			: { runtimePort: engine.runtimePort }),
		...(engine.runtimeDir === undefined
			? {}
			: { runtimeDir: engine.runtimeDir }),
		stdioTransport: bridgeT,
	});
	cleanups.push(async () => {
		await done.catch(() => {});
	});
	const client = new Client({ name: "bridge-test", version: "0.0.0" });
	await client.connect(clientT);
	cleanups.push(async () => {
		await client.close();
	});
	return client;
}

/**
 * @param {Client} client
 * @param {string} name
 * @param {Record<string, unknown>} [args]
 */
async function call(client, name, args = {}) {
	const res = await client.callTool({ name, arguments: args });
	const first = /** @type {{ content: Array<{ text?: string }> }} */ (res)
		.content[0];
	return { text: first.text ?? "", isError: res.isError === true };
}

/**
 * A tiny local origin that counts every request it receives.
 * @returns {Promise<{ port: number, hits: () => number }>}
 */
async function origin() {
	let hits = 0;
	const server = http.createServer((_req, res) => {
		hits += 1;
		const body = "<html><body>ok</body></html>";
		res.socket?.end(
			Buffer.from(
				`HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: ${body.length}\r\n\r\n${body}`,
				"latin1",
			),
		);
	});
	await new Promise((resolve) =>
		server.listen(0, "127.0.0.1", () => resolve(undefined)),
	);
	cleanups.push(
		() =>
			new Promise((resolve) => {
				server.closeAllConnections?.();
				server.close(() => resolve(undefined));
			}),
	);
	const address = /** @type {import("node:net").AddressInfo} */ (
		server.address()
	);
	return { port: address.port, hits: () => hits };
}

describe("engine-hosted MCP over HTTP", () => {
	it("lists the same tools as the stdio server", async () => {
		const engine = await engineApp();
		const client = await httpMcpClient(engine.url, engine.auth.credential);
		const { tools } = await client.listTools();
		expect(tools.map((t) => t.name).sort()).toEqual(EXPECTED_TOOLS);
	});

	it("runs read tools end to end", async () => {
		const engine = await engineApp();
		const client = await httpMcpClient(engine.url, engine.auth.credential);
		const out = await call(client, "list_scope_rules");
		expect(out.isError).toBe(false);
		expect(JSON.parse(out.text)[0].host_regex).toBe("127\\.0\\.0\\.1");
	});

	it("sends through the engine: the flow is recorded like any other", async () => {
		const engine = await engineApp();
		const lab = await origin();
		const client = await httpMcpClient(engine.url, engine.auth.credential);
		const raw = `GET / HTTP/1.1\r\nHost: 127.0.0.1:${lab.port}\r\nConnection: close\r\n\r\n`;
		const out = await call(client, "send_request", {
			request_b64: Buffer.from(raw, "latin1").toString("base64"),
			scheme: "http",
			port: lab.port,
		});
		expect(out.isError).toBe(false);
		const parsed = JSON.parse(out.text);
		expect(parsed.status).toBe(200);
		expect(lab.hits()).toBe(1);
		const flows = listFlows(engine.db);
		expect(flows).toHaveLength(1);
		expect(flows[0].source).toBe("agent");
	});

	it("rejects missing/wrong bearer and cookie-only auth", async () => {
		const engine = await engineApp();
		const body = JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: {
				protocolVersion: "2025-06-18",
				capabilities: {},
				clientInfo: { name: "probe", version: "0" },
			},
		});
		/**
		 * @param {Record<string, string>} headers
		 */
		const post = (headers) =>
			new Promise((resolve, reject) => {
				const req = http.request(
					{
						host: "127.0.0.1",
						port: engine.port,
						path: "/v1/mcp",
						method: "POST",
						headers: {
							"content-type": "application/json",
							accept: "application/json, text/event-stream",
							...headers,
						},
					},
					(res) => {
						let text = "";
						res.on("data", (chunk) => (text += chunk));
						res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
					},
				);
				req.on("error", reject);
				req.end(body);
			});
		const noAuth = await post({});
		expect(noAuth.status).toBe(401);
		const wrong = await post({ authorization: `Bearer ${"x".repeat(43)}` });
		expect(wrong.status).toBe(401);
		// a valid session cookie must NOT open the MCP surface (no CSRF path)
		const cookie = await post({
			cookie: `bc_api=${engine.auth.credential}`,
			origin: engine.url,
		});
		expect(cookie.status).toBe(403);
		expect(JSON.parse(cookie.text).error).toBe("mcp-bearer-required");
	});

	it("rejects a hostile Host header (DNS rebinding)", async () => {
		const engine = await engineApp();
		const res = await new Promise((resolve, reject) => {
			const req = http.request(
				{
					host: "127.0.0.1",
					port: engine.port,
					path: "/v1/mcp",
					method: "POST",
					setHost: false,
					headers: {
						Host: "evil.test",
						"content-type": "application/json",
						authorization: `Bearer ${engine.auth.credential}`,
					},
				},
				(r) => {
					let text = "";
					r.on("data", (chunk) => (text += chunk));
					r.on("end", () => resolve({ status: r.statusCode ?? 0 }));
				},
			);
			req.on("error", reject);
			req.end("{}");
		});
		expect(res.status).toBe(403);
	});

	it("answers an unknown session with 404 and a non-initialize POST with 400", async () => {
		const engine = await engineApp();
		const client = await httpMcpClient(engine.url, engine.auth.credential);
		// a fresh transport knows no session: hit the route with a fake one
		const res = await new Promise((resolve, reject) => {
			const req = http.request(
				{
					host: "127.0.0.1",
					port: engine.port,
					path: "/v1/mcp",
					method: "POST",
					headers: {
						"content-type": "application/json",
						accept: "application/json, text/event-stream",
						authorization: `Bearer ${engine.auth.credential}`,
						"mcp-session-id": "no-such-session",
					},
				},
				(r) => {
					let text = "";
					r.on("data", (chunk) => (text += chunk));
					r.on("end", () => resolve({ status: r.statusCode ?? 0, text }));
				},
			);
			req.on("error", reject);
			req.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }));
		});
		expect(res.status).toBe(404);
		expect(JSON.parse(res.text).error).toBe("mcp-session-unknown");
		// and a session-less POST that is not initialize is refused without
		// spinning up a server instance
		const noSession = await new Promise((resolve, reject) => {
			const req = http.request(
				{
					host: "127.0.0.1",
					port: engine.port,
					path: "/v1/mcp",
					method: "POST",
					headers: {
						"content-type": "application/json",
						authorization: `Bearer ${engine.auth.credential}`,
					},
				},
				(r) => {
					let text = "";
					r.on("data", (chunk) => (text += chunk));
					r.on("end", () => resolve({ status: r.statusCode ?? 0, text }));
				},
			);
			req.on("error", reject);
			req.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }));
		});
		expect(noSession.status).toBe(400);
		expect(JSON.parse(noSession.text).error).toBe("mcp-initialize-required");
		await client.close();
	});
});

describe("standalone mode", () => {
	it("lists the same tools as every other mode", async () => {
		const { client } = await standaloneClient();
		const { tools } = await client.listTools();
		expect(tools.map((t) => t.name).sort()).toEqual(EXPECTED_TOOLS);
	});

	it("gates exactly the engine tools, with a typed capability error", async () => {
		// the guard list and the engine's gate list must not drift apart
		expect([...ENGINE_TOOLS_IMPL].sort()).toEqual([...ENGINE_TOOLS].sort());
		const { client, db } = await standaloneClient();
		for (const tool of ENGINE_TOOLS) {
			const out = await call(client, tool, {
				request_b64: Buffer.from(
					"GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
					"latin1",
				).toString("base64"),
				target_url: "http://127.0.0.1:1/",
				baseline_flow_id: 1,
				roles: [{ name: "anon", headers: {} }],
			});
			expect(out.isError, tool).toBe(true);
			expect(JSON.parse(out.text), tool).toMatchObject({
				code: "capability-unavailable",
				prerequisite: "run bc serve",
			});
		}
		// nothing was recorded and nothing was sent for the refusals
		expect(listFlows(db)).toHaveLength(0);
		expect(listAuditEntries(db)).toHaveLength(0);
	});

	it("sends nothing even when a real origin is listening", async () => {
		const lab = await origin();
		const { client, db } = await standaloneClient();
		const raw = `GET / HTTP/1.1\r\nHost: 127.0.0.1:${lab.port}\r\nConnection: close\r\n\r\n`;
		const out = await call(client, "send_request", {
			request_b64: Buffer.from(raw, "latin1").toString("base64"),
			scheme: "http",
			port: lab.port,
		});
		expect(out.isError).toBe(true);
		expect(lab.hits()).toBe(0);
		expect(listFlows(db)).toHaveLength(0);
	});

	it("still serves local reads and local writes", async () => {
		const { client, db } = await standaloneClient();
		const rules = await call(client, "list_scope_rules");
		expect(rules.isError).toBe(false);
		const scope = await call(client, "check_scope", {
			url: "http://127.0.0.1/admin",
		});
		expect(JSON.parse(scope.text).in_scope).toBe(true);
		// parking a POC is a local db write — allowed standalone, sends nothing
		const poc = await call(client, "save_poc_to_repeater", {
			name: "local poc",
			request_b64: Buffer.from(
				"GET /poc HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
				"latin1",
			).toString("base64"),
			scheme: "http",
		});
		expect(poc.isError).toBe(false);
		expect(listFlows(db)).toHaveLength(0);
	});
});

describe("the stdio bridge", () => {
	it("forwards the engine's tool list and calls transparently", async () => {
		const engine = await engineApp();
		const client = await bridgeClient({ url: engine.url, auth: engine.auth });
		const { tools } = await client.listTools();
		expect(tools.map((t) => t.name).sort()).toEqual(EXPECTED_TOOLS);
		const out = await call(client, "list_scope_rules");
		expect(out.isError).toBe(false);
		expect(JSON.parse(out.text)[0].host_regex).toBe("127\\.0\\.0\\.1");
		// a send through the bridge lands in the ENGINE's db, source=agent
		const lab = await origin();
		const raw = `GET / HTTP/1.1\r\nHost: 127.0.0.1:${lab.port}\r\nConnection: close\r\n\r\n`;
		const sent = await call(client, "send_request", {
			request_b64: Buffer.from(raw, "latin1").toString("base64"),
			scheme: "http",
			port: lab.port,
		});
		expect(sent.isError).toBe(false);
		expect(JSON.parse(sent.text).status).toBe(200);
		expect(listFlows(engine.db)).toHaveLength(1);
	});

	it("relays elicitation to the stdio client and back", async () => {
		const eliciting = await elicitingEngine("test-credential");
		const [clientT, bridgeT] = InMemoryTransport.createLinkedPair();
		const done = runMcpBridge({
			engineUrl: eliciting.url,
			credential: "test-credential",
			stdioTransport: bridgeT,
		});
		cleanups.push(async () => {
			await done.catch(() => {});
		});
		const client = new Client(
			{ name: "elicitation-test", version: "0.0.0" },
			{ capabilities: { elicitation: { form: {} } } },
		);
		/** @type {Array<{ message?: string }>} */
		const elicited = [];
		client.setRequestHandler(ElicitRequestSchema, async (request) => {
			elicited.push(request.params);
			return { action: "accept", content: { approve: true } };
		});
		await client.connect(clientT);
		cleanups.push(async () => {
			await client.close();
		});
		const out = await call(client, "ask", { note: "probe" });
		expect(out.isError).toBe(false);
		expect(JSON.parse(out.text)).toMatchObject({
			action: "accept",
			content: { approve: true },
		});
		// the elicitation reached the stdio client verbatim — the bridge
		// relayed it and never answered for the operator
		expect(elicited).toHaveLength(1);
		expect(elicited[0].message).toContain("probe");
	});
});

/**
 * A tiny engine-hosted MCP endpoint whose single tool elicits before
 * answering — the Stage 4 approval shape, exercised through the bridge.
 * Plain node:http + the low-level Server: the tests/ workspace resolves
 * neither fastify nor zod (engine workspace deps).
 * @param {string} credential
 */
async function elicitingEngine(credential) {
	const transport = new StreamableHTTPServerTransport({
		sessionIdGenerator: () => randomUUID(),
	});
	const server = new Server(
		{ name: "eliciting", version: "0.0.0" },
		{ capabilities: { tools: {} } },
	);
	server.setRequestHandler(ListToolsRequestSchema, async () => ({
		tools: [
			{
				name: "ask",
				description: "elicit an approval, then answer with it",
				inputSchema: {
					type: "object",
					properties: { note: { type: "string", maxLength: 200 } },
					required: ["note"],
				},
			},
		],
	}));
	server.setRequestHandler(CallToolRequestSchema, async (request) => {
		const note = String(
			/** @type {{ note?: unknown } | undefined} */ (request.params.arguments)
				?.note ?? "",
		);
		const result = await server.elicitInput({
			message: `approve "${note}"?`,
			requestedSchema: {
				type: "object",
				properties: { approve: { type: "boolean", title: "Approve" } },
				required: ["approve"],
			},
		});
		return { content: [{ type: "text", text: JSON.stringify(result) }] };
	});
	await server.connect(transport);

	const httpServer = http.createServer(async (req, res) => {
		if (req.headers.authorization !== `Bearer ${credential}`) {
			res.writeHead(401, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: "unauthorized" }));
			return;
		}
		/** @type {unknown} */
		let body;
		if (req.method === "POST") {
			const chunks = [];
			for await (const chunk of req) chunks.push(chunk);
			const text = Buffer.concat(chunks).toString("utf8");
			try {
				body = text === "" ? undefined : JSON.parse(text);
			} catch {
				res.writeHead(400).end();
				return;
			}
		}
		await transport.handleRequest(req, res, body);
	});
	await new Promise((resolve) =>
		httpServer.listen(0, "127.0.0.1", () => resolve(undefined)),
	);
	const address = /** @type {import("node:net").AddressInfo} */ (
		httpServer.address()
	);
	cleanups.push(async () => {
		httpServer.closeAllConnections?.();
		await new Promise((resolve) => httpServer.close(() => resolve(undefined)));
		await transport.close();
		await server.close();
	});
	return { url: `http://127.0.0.1:${address.port}` };
}

describe("engine discovery", () => {
	it("selects the single live engine matching the db", () => {
		const dir = tempDir();
		const dbPath = join(dir, "project.sqlite");
		const auth = generateApiAuth();
		writeApiRuntimeState(8123, auth, dbPath, dir);
		const selection = selectEngine({ dbPath, runtimeDir: dir });
		expect(selection).toMatchObject({
			kind: "bridge",
			port: 8123,
			engineUrl: "http://127.0.0.1:8123",
			credential: auth.credential,
		});
	});

	it("throws multiple-engines when several live engines match", () => {
		const dir = tempDir();
		const dbPath = join(dir, "project.sqlite");
		writeApiRuntimeState(8123, generateApiAuth(), dbPath, dir);
		writeApiRuntimeState(8124, generateApiAuth(), dbPath, dir);
		expect(() => selectEngine({ dbPath, runtimeDir: dir })).toThrow(
			/multiple-engines/,
		);
		// an explicit --port resolves the ambiguity
		const selection = selectEngine({ dbPath, port: 8124, runtimeDir: dir });
		expect(selection).toMatchObject({ kind: "bridge", port: 8124 });
	});

	it("ignores stale runtime records (dead pid)", async () => {
		const dir = tempDir();
		const dbPath = join(dir, "project.sqlite");
		const deadPid = await deadProcessPid();
		writeStaleRecord(dir, 8125, dbPath, deadPid);
		expect(selectEngine({ dbPath, runtimeDir: dir })).toEqual({
			kind: "standalone",
		});
		expect(() => selectEngine({ dbPath, port: 8125, runtimeDir: dir })).toThrow(
			/engine-not-running/,
		);
	});

	it("ignores records for a different project db", () => {
		const dir = tempDir();
		const dbPath = join(dir, "project.sqlite");
		writeApiRuntimeState(
			8126,
			generateApiAuth(),
			join(dir, "other.sqlite"),
			dir,
		);
		expect(selectEngine({ dbPath, runtimeDir: dir })).toEqual({
			kind: "standalone",
		});
		expect(() => selectEngine({ dbPath, port: 8126, runtimeDir: dir })).toThrow(
			/project-mismatch/,
		);
	});

	it("bridges after an engine restart picks up the rotated credential", async () => {
		const dir = tempDir();
		const dbPath = join(dir, "project.sqlite");
		const db = openDb(dbPath);
		seedScope(db);
		cleanups.push(async () => {
			db.close();
		});
		const auth1 = generateApiAuth();
		const app1 = createApiApp({ db, auth: auth1, blobStore: null });
		await app1.listen({ port: 0, host: "127.0.0.1" });
		const address = /** @type {{ port: number }} */ (app1.server.address());
		const port = address.port;
		writeApiRuntimeState(port, auth1, dbPath, dir);
		const client = await bridgeClient({
			url: `http://127.0.0.1:${port}`,
			auth: auth1,
			runtimePort: port,
			runtimeDir: dir,
		});
		const first = await call(client, "list_scope_rules");
		expect(first.isError).toBe(false);

		// the engine dies and comes back on the same port with a NEW credential
		await app1.close();
		const auth2 = generateApiAuth();
		const app2 = createApiApp({ db, auth: auth2, blobStore: null });
		await app2.listen({ port, host: "127.0.0.1" });
		writeApiRuntimeState(port, auth2, dbPath, dir);
		cleanups.push(async () => {
			await app2.close();
		});

		// a call in flight during the restart may fail (the bridge never
		// replays a request it cannot prove was not processed); the next call
		// reconnects with the rotated credential — poll the recovery, bounded
		let second = await call(client, "list_scope_rules");
		for (let attempt = 0; attempt < 20 && second.isError; attempt += 1) {
			await new Promise((resolve) => setTimeout(resolve, 50));
			second = await call(client, "list_scope_rules");
		}
		expect(second.isError).toBe(false);
		expect(JSON.parse(second.text)[0].host_regex).toBe("127\\.0\\.0\\.1");
	});
});

describe("bridge failure handling", () => {
	it("answers engine-unavailable when the engine is gone", async () => {
		const engine = await engineApp();
		const client = await bridgeClient({ url: engine.url, auth: engine.auth });
		const ok = await call(client, "list_scope_rules");
		expect(ok.isError).toBe(false);
		await engine.app.close();
		const gone = await call(client, "list_scope_rules");
		expect(gone.isError).toBe(true);
		expect(JSON.parse(gone.text)).toMatchObject({
			code: "engine-unavailable",
			prerequisite: "run bc serve",
		});
	});
});

/** @returns {string} a fresh temp dir, removed with the test */
function tempDir() {
	const dir = mkdtempSync(join(tmpdir(), "bc-mcp-modes-"));
	cleanups.push(async () => {
		rmSync(dir, {
			recursive: true,
			force: true,
			maxRetries: 5,
			retryDelay: 50,
		});
	});
	return dir;
}

/**
 * @param {string} dir
 * @param {number} port
 * @param {string} dbPath
 * @param {number} pid
 */
function writeStaleRecord(dir, port, dbPath, pid) {
	writeFileSync(
		join(dir, `api-${port}.json`),
		JSON.stringify({
			pid,
			startedAt: new Date().toISOString(),
			engineUrl: `http://127.0.0.1:${port}`,
			credential: "x".repeat(43),
			bootstrapSecret: "y".repeat(43),
			dbPath,
		}),
	);
}

/** A pid that is guaranteed dead: a child that already exited. */
async function deadProcessPid() {
	const child = spawn(process.execPath, ["-e", ""]);
	await new Promise((resolve) => child.once("exit", () => resolve(undefined)));
	return /** @type {number} */ (child.pid);
}
