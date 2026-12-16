import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { createMcpServer } from "../engine/api/mcp_server.js";
import { loadOrCreateCa } from "../engine/proxy/tls/ca.js";
import { LeafCertCache } from "../engine/proxy/tls/certs.js";
import { listFlows, listRepeaterPocs, openDb } from "../engine/store/repo.js";
import { chunkedGzipBody, chunkedGzipResponse } from "./helpers/http.js";

/** @type {Array<() => Promise<void>>} */
const cleanups = [];
/** @type {string[]} */
const tempDirs = [];
afterEach(async () => {
	for (const c of cleanups.reverse()) await c();
	cleanups.length = 0;
});
afterEach(() => {
	for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
	tempDirs.length = 0;
});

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

/**
 * @param {{ hostRegex?: string }} [opts]
 */
async function makeClient({ hostRegex = "lab" } = {}) {
	const db = openDb(":memory:");
	db.prepare(
		`INSERT INTO scope_rule (kind, host_regex, path_regex, enabled, note)
		 VALUES ('include', ?, NULL, 1, 'test lab')`,
	).run(hostRegex);
	const server = createMcpServer({ db, blobStore: null });
	const clientSide = new Client({ name: "test", version: "0.0.0" });
	const [clientT, serverT] = InMemoryTransport.createLinkedPair();
	await server.connect(serverT);
	await clientSide.connect(clientT);
	return { client: clientSide, db };
}

/**
 * Inserts a complete http(s) flow with a response head, for passive checks.
 * @param {import("better-sqlite3").Database} db
 * @param {{ scheme?: "http" | "https", host?: string, port?: number, target?: string, resHead: string, resBody?: Buffer }} opts
 * @returns {number} flow id
 */
function insertFlow(
	db,
	{
		scheme = "https",
		host = "lab",
		port = 443,
		target = "/",
		resHead,
		resBody,
	},
) {
	const info = db
		.prepare(
			`INSERT INTO flow (ts_ms, source, state, fidelity, in_scope, scheme, host, port, method, target, req_head, req_body, req_body_ref, req_body_len, req_body_seen, req_body_truncated, res_head, res_body, res_body_ref, res_body_len, res_body_seen, res_body_truncated, tls_info, tags, notes, parent_flow_id)
			 VALUES (?, 'proxy', 'complete', 'raw', 1, ?, ?, ?, 'GET', ?, ?, NULL, NULL, 0, NULL, 0, ?, ?, NULL, ?, NULL, 0, NULL, '[]', '', NULL)`,
		)
		.run(
			1,
			scheme,
			host,
			port,
			target,
			Buffer.from(`GET ${target} HTTP/1.1\r\nHost: ${host}\r\n\r\n`, "latin1"),
			Buffer.from(resHead, "latin1"),
			resBody ?? null,
			resBody?.length ?? 0,
		);
	return Number(info.lastInsertRowid);
}

/**
 * Plain HTTP origin that answers one scripted response per path.
 * @param {(path: string) => string | Buffer} respond - raw response bytes per request path
 * @returns {Promise<number>} port
 */
async function httpOrigin(respond) {
	const server = http.createServer((req, res) => {
		const response = respond(req.url ?? "/");
		res.socket?.end(
			Buffer.isBuffer(response) ? response : Buffer.from(response, "latin1"),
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
	return /** @type {import("node:net").AddressInfo} */ (server.address()).port;
}

/**
 * HTTPS origin with its own CA + leaf, for sender default-port coverage.
 * @param {string} host
 * @param {(seen: string) => string} respond
 * @param {number} [port] - bind a fixed port when given (443 coverage)
 * @returns {Promise<number>} port
 */
async function tlsOrigin(host, respond, port) {
	const caDir = mkdtempSync(join(tmpdir(), "bc-mcp-ca-"));
	tempDirs.push(caDir);
	const ca = await loadOrCreateCa(caDir);
	const leaf = await new LeafCertCache(ca).forHost(host);
	/** @type {Set<tls.TLSSocket>} */
	const sockets = new Set();
	const server = tls.createServer(
		{ key: leaf.key, cert: leaf.cert },
		(sock) => {
			sockets.add(sock);
			/** @type {Buffer[]} */
			const chunks = [];
			sock.on("data", (/** @type {Buffer} */ d) => {
				chunks.push(d);
				const seen = Buffer.concat(chunks).toString("latin1");
				if (seen.includes("\r\n\r\n")) {
					sock.write(Buffer.from(respond(seen), "latin1"));
				}
			});
		},
	);
	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(port ?? 0, "127.0.0.1", () => resolve(undefined));
	});
	cleanups.push(async () => {
		for (const s of sockets) s.destroy();
		await new Promise((resolve) => server.close(() => resolve(undefined)));
	});
	return /** @type {import("node:net").AddressInfo} */ (server.address()).port;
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
		expect(names).toContain("save_poc_to_repeater");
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

	it("send_request defaults scheme https to port 443", {
		timeout: 20000,
	}, async (ctx) => {
		// a scheme-https raw send with a bare Host must not fall through to the
		// sender's http-default 80. Port 443 needs a real listener; skip when
		// the environment has one already bound.
		try {
			const probe = tls.createServer();
			await new Promise((resolve, reject) => {
				probe.once("error", reject);
				probe.listen(443, "127.0.0.1", () => resolve(undefined));
			});
			probe.close();
		} catch {
			ctx.skip();
			return;
		}
		const originPort = await tlsOrigin(
			"127.0.0.1",
			() => "HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\nOKAY",
			443,
		);
		expect(originPort).toBe(443);
		const { client: c } = await makeClient({ hostRegex: "127\\.0\\.0\\.1" });
		const req = Buffer.from("GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
		const res = await c.callTool({
			name: "send_request",
			arguments: { request_b64: req.toString("base64"), scheme: "https" },
		});
		expect(res.isError ?? false).toBe(false);
		expect(JSON.parse(resultText(res)).status).toBe(200);
		await c.close();
	});

	it("run_passive_scan applies the recorded scheme on https flows", async () => {
		const { client: c, db } = await makeClient();
		const id = insertFlow(db, {
			scheme: "https",
			resHead:
				"HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nSet-Cookie: session=abc\r\n\r\n",
		});
		const res = await c.callTool({
			name: "run_passive_scan",
			arguments: { ids: [id] },
		});
		const parsed = JSON.parse(resultText(res));
		const ids = parsed.results[0].findings.map(
			(/** @type {{ id: string }} */ f) => f.id,
		);
		// both scheme-aware checks must fire on an https flow: the tool used to
		// drop the scheme, hiding HSTS and cookie-Secure findings from MCP users
		expect(ids).toContain("missing-strict-transport-security");
		expect(ids).toContain("cookie-missing-secure");
		await c.close();
	});

	it("run_passive_scan isolates malformed and binary bodies", async () => {
		const { client: c, db } = await makeClient();
		const malformed = insertFlow(db, {
			resHead:
				"HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Encoding: gzip\r\n\r\n",
			resBody: Buffer.from("not-gzip", "latin1"),
		});
		const binary = insertFlow(db, {
			resHead:
				"HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\n\r\n",
			resBody: Buffer.from([0x00, 0xff, 0x80, 0x01]),
		});
		const html = "<html><body>Powered by PHP/8.2.1</body></html>";
		const valid = insertFlow(db, {
			resHead:
				"HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nTransfer-Encoding: chunked\r\nContent-Encoding: gzip\r\n\r\n",
			resBody: chunkedGzipBody(html),
		});

		const res = await c.callTool({
			name: "run_passive_scan",
			arguments: { ids: [malformed, binary, valid] },
		});
		expect(res.isError ?? false).toBe(false);
		const parsed = JSON.parse(resultText(res));
		expect(parsed.scanned).toBe(3);
		expect(parsed.results).toHaveLength(3);
		const validResult = parsed.results.find(
			(/** @type {{ flow_id: number }} */ row) => row.flow_id === valid,
		);
		expect(
			validResult.findings.some(
				(/** @type {{ id: string, detail: string }} */ finding) =>
					finding.id === "version-disclosure-body" &&
					finding.detail.includes("8.2.1"),
			),
		).toBe(true);
		await c.close();
	});

	it("crawl_target follows unquoted same-origin links", {
		timeout: 20000,
	}, async () => {
		const port = await httpOrigin((path) =>
			path === "/"
				? "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: 50\r\n\r\n<a href=/second>go</a><form action=/submit></form>"
				: "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 3\r\n\r\ntail",
		);
		const { client: c, db } = await makeClient({
			hostRegex: "127\\.0\\.0\\.1",
		});
		const res = await c.callTool({
			name: "crawl_target",
			arguments: {
				target_url: `http://127.0.0.1:${port}/`,
				max_pages: 5,
			},
		});
		expect(res.isError ?? false).toBe(false);
		const parsed = JSON.parse(resultText(res));
		expect(parsed.crawled, JSON.stringify(parsed)).toBe(3);
		const paths = parsed.results.map(
			(/** @type {{ url: string }} */ r) => new URL(r.url).pathname,
		);
		expect(paths).toContain("/second");
		expect(paths).toContain("/submit");
		expect(parsed.errors).toBeUndefined();
		expect(listFlows(db, { source: "agent" })).toHaveLength(3);
		await c.close();
	});

	it("crawl_target discovers links in chunked gzip HTML", {
		timeout: 20000,
	}, async () => {
		const port = await httpOrigin((path) =>
			path === "/"
				? chunkedGzipResponse(
						"<html><body><a href='/compressed-next'>next</a></body></html>",
					)
				: "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 4\r\n\r\ntail",
		);
		const { client: c, db } = await makeClient({
			hostRegex: "127\\.0\\.0\\.1",
		});
		const res = await c.callTool({
			name: "crawl_target",
			arguments: {
				target_url: `http://127.0.0.1:${port}/`,
				max_depth: 2,
				max_pages: 5,
			},
		});
		expect(res.isError ?? false).toBe(false);
		const parsed = JSON.parse(resultText(res));
		expect(parsed.crawled).toBe(2);
		expect(
			parsed.results.some(
				(/** @type {{ url: string }} */ row) =>
					new URL(row.url).pathname === "/compressed-next",
			),
		).toBe(true);
		const stored = listFlows(db, { source: "agent" });
		const first = stored.find((flow) => flow.target === "/");
		expect(
			first?.res_body?.equals(
				chunkedGzipBody(
					"<html><body><a href='/compressed-next'>next</a></body></html>",
				),
			),
		).toBe(true);
		await c.close();
	});

	it("crawl_target reports unreachable origins instead of pretending success", {
		timeout: 20000,
	}, async () => {
		// grab a free port, then close it — nothing is listening there anymore
		const probe = http.createServer();
		await new Promise((resolve) =>
			probe.listen(0, "127.0.0.1", () => resolve(undefined)),
		);
		const port = /** @type {import("node:net").AddressInfo} */ (probe.address())
			.port;
		await new Promise((resolve) => probe.close(() => resolve(undefined)));

		const { client: c } = await makeClient({ hostRegex: "127\\.0\\.0\\.1" });
		const res = await c.callTool({
			name: "crawl_target",
			arguments: { target_url: `http://127.0.0.1:${port}/`, max_pages: 3 },
		});
		expect(res.isError ?? false).toBe(false);
		const parsed = JSON.parse(resultText(res));
		expect(parsed.crawled).toBe(0);
		expect(parsed.errors).toHaveLength(1);
		expect(parsed.errors[0].error).toContain("ECONNREFUSED");
		await c.close();
	});

	it("save_poc_to_repeater parks the request without sending it", async () => {
		const { client: c, db } = await makeClient();
		const raw = Buffer.from(
			"GET /poc?id=1' HTTP/1.1\r\nHost: lab\r\n\r\n",
			"latin1",
		);
		const res = await c.callTool({
			name: "save_poc_to_repeater",
			arguments: {
				name: "SQLi ?id",
				request_b64: raw.toString("base64"),
				notes: "quote probe",
			},
		});
		expect(res.isError ?? false).toBe(false);
		const parsed = JSON.parse(resultText(res));
		expect(parsed.sent).toBe(false);
		expect(parsed.queued_for).toBe("repeater");
		// the POC is parked in the project database, and nothing was sent
		const pocs = listRepeaterPocs(db);
		expect(pocs).toHaveLength(1);
		expect(pocs[0].name).toBe("SQLi ?id");
		expect(listFlows(db)).toHaveLength(0);
		await c.close();
	});

	it("save_poc_to_repeater can reuse a recorded flow's request", async () => {
		const { client: c, db } = await makeClient();
		const id = insertFlow(db, {
			scheme: "http",
			host: "lab",
			port: 80,
			target: "/reused",
			resHead: "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok",
		});
		const res = await c.callTool({
			name: "save_poc_to_repeater",
			arguments: { flow_id: id },
		});
		expect(res.isError ?? false).toBe(false);
		const pocs = listRepeaterPocs(db);
		expect(pocs).toHaveLength(1);
		expect(pocs[0].flow_id).toBe(id);
		expect(pocs[0].target).toBe("/reused");
		await c.close();
	});

	it("save_poc_to_repeater refuses out-of-scope targets", async () => {
		const { client: c, db } = await makeClient({ hostRegex: "lab" });
		const raw = Buffer.from("GET / HTTP/1.1\r\nHost: evil.test\r\n\r\n");
		const res = await c.callTool({
			name: "save_poc_to_repeater",
			arguments: { request_b64: raw.toString("base64") },
		});
		expect(res.isError).toBe(true);
		expect(resultText(res).startsWith("out-of-scope")).toBe(true);
		expect(listRepeaterPocs(db)).toHaveLength(0);
		await c.close();
	});

	it("save_poc_to_repeater needs exactly one source", async () => {
		const { client: c, db } = await makeClient();
		const neither = await c.callTool({
			name: "save_poc_to_repeater",
			arguments: {},
		});
		expect(neither.isError).toBe(true);
		expect(resultText(neither)).toContain("exactly one");
		const both = await c.callTool({
			name: "save_poc_to_repeater",
			arguments: {
				flow_id: 1,
				request_b64: Buffer.from(
					"GET / HTTP/1.1\r\nHost: lab\r\n\r\n",
				).toString("base64"),
			},
		});
		expect(both.isError).toBe(true);
		expect(listRepeaterPocs(db)).toHaveLength(0);
		await c.close();
	});
});
