// Phase 2 Gate A: local-only, non-destructive verification of Stage 0.
import http from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { generateApiAuth } from "../../engine/api/auth.js";
import { createMcpServer } from "../../engine/api/mcp_server.js";
import { createApiApp } from "../../engine/api/rest.js";
import { sendRaw } from "../../engine/pipeline/sender.js";
import { addScopeRule, listFlows, openDb } from "../../engine/store/repo.js";
import {
	closeTestWebSocket,
	createApiTestApp,
	rawHttpRequest,
	webSocketUpgrade,
} from "../../tests/helpers/api.js";

const cleanups = [];
/** @param {() => Promise<void> | void} fn */
function cleanup(fn) {
	cleanups.push(fn);
}
function check(name, ok) {
	console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}`);
	if (!ok) throw new Error(name);
}

/** @param {(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse, body: string) => void} handler */
async function origin(handler) {
	const server = http.createServer((req, res) => {
		const chunks = [];
		req.on("data", (chunk) => chunks.push(chunk));
		req.on("end", () =>
			handler(req, res, Buffer.concat(chunks).toString("latin1")),
		);
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	cleanup(
		() =>
			new Promise((resolve) => {
				server.closeAllConnections?.();
				server.close(() => resolve(undefined));
			}),
	);
	return server.address().port;
}

function answer(res, body, status = 200, headers = {}) {
	res.writeHead(status, {
		"content-type": "text/plain",
		"content-length": Buffer.byteLength(body),
		...headers,
	});
	res.end(body);
}

async function verifyMacro() {
	let loginRuns = 0;
	const port = await origin((req, res) => {
		if (req.url === "/login") {
			loginRuns += 1;
			answer(res, '<input name="csrf" value="tok123">');
			return;
		}
		answer(res, "done");
	});
	const db = openDb(":memory:");
	cleanup(() => db.close());
	addScopeRule(db, { kind: "include", hostRegex: ".*" });
	const app = createApiTestApp({ db });
	cleanup(() => app.close());
	const created = await app.inject({
		method: "POST",
		url: "/v1/macros",
		payload: {
			name: "login",
			raw_b64: Buffer.from(
				`GET /login HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`,
				"latin1",
			).toString("base64"),
			extractions: [{ name: "csrf", pattern: 'name="csrf" value="([^"]+)"' }],
		},
	});
	const macroId = created.json().macro.id;
	const sent = await app.inject({
		method: "POST",
		url: "/v1/repeater/send",
		payload: {
			raw_b64: Buffer.from(
				`POST /submit HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Length: 12\r\n\r\ncsrf={{csrf}}`,
				"latin1",
			).toString("base64"),
			macro_ids: [macroId],
		},
	});
	check(
		"one Repeater Send runs one macro",
		sent.statusCode === 200 && loginRuns === 1,
	);
	check(
		"macro and final flow are recorded exactly once",
		listFlows(db, { source: "macro" }).length === 1 &&
			listFlows(db, { source: "repeater" }).length === 1,
	);
	check(
		"send returns exact resolved request bytes",
		Buffer.from(sent.json().req_b64, "base64")
			.toString("latin1")
			.includes("csrf=tok123"),
	);
}

async function verifyRedirect() {
	/** @type {import("node:http").IncomingHttpHeaders | undefined} */
	let secondHeaders;
	const secondPort = await origin((req, res) => {
		secondHeaders = req.headers;
		answer(res, "ok");
	});
	const firstPort = await origin((_req, res) => {
		answer(res, "", 302, { location: `http://127.0.0.1:${secondPort}/second` });
	});
	const db = openDb(":memory:");
	cleanup(() => db.close());
	addScopeRule(db, { kind: "include", hostRegex: ".*" });
	const result = await sendRaw({
		db,
		raw: Buffer.from(
			`GET /first HTTP/1.1\r\nHost: 127.0.0.1:${firstPort}\r\nAuthorization: Bearer secret\r\nProxy-Authorization: Basic secret\r\nCookie: sid=secret\r\n\r\n`,
			"latin1",
		),
		followRedirects: true,
	});
	check("cross-origin redirect completes in scope", result.status === 200);
	check(
		"cross-origin redirect strips credentials",
		secondHeaders?.authorization === undefined &&
			secondHeaders?.["proxy-authorization"] === undefined &&
			secondHeaders?.cookie === undefined,
	);
}

async function verifyApiAuth() {
	const db = openDb(":memory:");
	const auth = generateApiAuth();
	const app = createApiApp({ db, auth });
	cleanup(async () => {
		await app.close();
		db.close();
	});
	await app.listen({ port: 0, host: "127.0.0.1" });
	const port = app.server.address().port;
	const bearer = `Bearer ${auth.credential}`;
	const badHost = await rawHttpRequest(port, {
		headers: { host: "attacker.test", authorization: bearer },
	});
	check("hostile Host is rejected", badHost.status === 403);
	const badOrigin = await rawHttpRequest(port, {
		headers: { authorization: bearer, origin: "https://attacker.test" },
	});
	check("hostile Origin is rejected", badOrigin.status === 403);
	const missing = await webSocketUpgrade(port);
	check("WebSocket requires a credential", missing.status === 401);
	closeTestWebSocket(missing.socket);
	const valid = await webSocketUpgrade(port, { authorization: bearer });
	check("valid bearer upgrades WebSocket", valid.status === 101);
	closeTestWebSocket(valid.socket);
}

async function mcpClient() {
	const db = openDb(":memory:");
	addScopeRule(db, { kind: "include", hostRegex: "^127\\.0\\.0\\.1$" });
	const server = createMcpServer({ db, blobStore: null });
	const client = new Client({ name: "stage0-gate", version: "1.0.0" });
	const [clientT, serverT] = InMemoryTransport.createLinkedPair();
	await server.connect(serverT);
	await client.connect(clientT);
	cleanup(async () => {
		await client.close();
		db.close();
	});
	return { client, db };
}

async function runCode(client, code, args = {}) {
	const result = await client.callTool({
		name: "run_code",
		arguments: { code, ...args },
	});
	return JSON.parse(result.content[0]?.text ?? "{}");
}

async function verifyCodeMode() {
	const port = await origin((_req, res) => answer(res, "ok"));
	const { client, db } = await mcpClient();
	const raw = `GET / HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`;
	const readOnly = await runCode(
		client,
		`const direct = await bc.send_request({
			 request_b64: Buffer.from(${JSON.stringify(raw)}, "latin1").toString("base64"),
			 port: ${port},
		 });
		 const crawl = await bc.crawl_target({
			 target_url: "http://127.0.0.1:${port}/", max_pages: 1,
		 });
		 return { direct: direct.ok, crawl: crawl.data.cut };`,
		{ max_sends: 0 },
	);
	check(
		"read-only code mode blocks direct send and crawl",
		readOnly.result.direct === false &&
			readOnly.result.crawl === true &&
			listFlows(db).length === 0,
	);
	const sent = await runCode(
		client,
		`return bc.send_request({
			 request_b64: Buffer.from(${JSON.stringify(raw)}, "latin1").toString("base64"),
			 port: ${port},
		 });`,
		{ max_sends: 1 },
	);
	check(
		"actual request is recorded and audited",
		sent.stats.send_calls === 1 &&
			listFlows(db).length === 1 &&
			db
				.prepare(
					"SELECT COUNT(*) AS n FROM audit_log WHERE action = 'network-request'",
				)
				.get().n === 1,
	);
}

async function verifyCancellation() {
	const port = await origin((_req, res) => {
		setTimeout(() => answer(res, "late"), 5000);
	});
	const { client, db } = await mcpClient();
	const raw = `GET /slow HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`;
	const out = await runCode(
		client,
		`return bc.send_request({
			 request_b64: Buffer.from(${JSON.stringify(raw)}, "latin1").toString("base64"),
			 port: ${port}, timeout_ms: 10000,
		 });`,
		{ timeout_ms: 1000 },
	);
	const flows = listFlows(db);
	check(
		"timeout aborts in-flight send and leaves terminal flow",
		out.ok === false && flows.length === 1 && flows[0]?.state === "aborted",
	);
}

try {
	await verifyMacro();
	await verifyRedirect();
	await verifyApiAuth();
	await verifyCodeMode();
	await verifyCancellation();
	console.log("\nPHASE 2 GATE A: PASS");
} finally {
	for (const fn of cleanups.reverse()) await fn();
}
