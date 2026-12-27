// Every MCP tool, exercised end to end.
//
// The file has two jobs:
//   1. the tool-set guard — the registered tool list must match the list
//      below, so a new tool cannot land without a test (and a doc entry);
//   2. one test per tool, against a real local origin, so the assertions
//      cover the whole path (engine → sender → store → MCP result) and not
//      just the schema.
//
// The read-only tools are proven read-only: the flow count must not change.
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { createMcpServer } from "../engine/api/mcp_server.js";
import {
	installExtensionFromBundle,
	writeExtensionBundle,
} from "../engine/extension/index.js";
import { HookRegistry } from "../engine/pipeline/hooks.js";
import { bus } from "../engine/store/bus.js";
import {
	addDomSinkEvent,
	addIntruderResult,
	addOastInteraction,
	createIntruderJob,
	createMacro,
	createOastToken,
	listAuditEntries,
	listFlows,
	openDb,
	recordBrowserEvent,
} from "../engine/store/repo.js";
import { EXPECTED_TOOLS } from "./mcp-expected-tools.js";

/** @type {Array<() => Promise<void>>} */
const cleanups = [];
afterEach(async () => {
	for (const c of cleanups.reverse()) await c();
	cleanups.length = 0;
});

/**
 * A local origin with pages to crawl, a form to mutate and a body to search.
 * @returns {Promise<number>} the port
 */
async function origin() {
	/**
	 * @param {string} body
	 * @returns {Buffer}
	 */
	const page = (body) =>
		Buffer.from(
			`HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: ${Buffer.byteLength(
				body,
			)}\r\n\r\n${body}`,
			"latin1",
		);
	const server = http.createServer((req, res) => {
		const path = req.url ?? "/";
		if (path === "/") {
			res.socket?.end(
				page(
					"<html><body><a href='/page2'>next</a>" +
						"<form method='POST' action='/login'>" +
						"<input name='uid' value=''><input name='passw' value=''>" +
						"</form></body></html>",
				),
			);
			return;
		}
		if (path === "/page2") {
			res.socket?.end(
				page("<html><body><a href='/page3'>deep</a></body></html>"),
			);
			return;
		}
		if (path === "/data") {
			const body = "needle-in-the-haystack";
			res.socket?.end(
				Buffer.from(
					`HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: ${body.length}\r\n\r\n${body}`,
					"latin1",
				),
			);
			return;
		}
		res.socket?.end(page("<html><body>ok</body></html>"));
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

/** A page whose two links both reset the connection. */
async function deadLinkOrigin() {
	const server = http.createServer((req, res) => {
		if (req.url === "/") {
			const body = "<a href='/dead1'>one</a><a href='/dead2'>two</a>";
			res.socket?.end(
				Buffer.from(
					`HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: ${body.length}\r\n\r\n${body}`,
					"latin1",
				),
			);
			return;
		}
		req.socket.resetAndDestroy();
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
 * @param {{ hostRegex?: string }} [opts]
 */
async function makeClient({ hostRegex = "127\\.0\\.0\\.1" } = {}) {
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
 * Calls a tool and returns its text plus the parsed JSON (when it is JSON).
 * @param {Client} client
 * @param {string} name
 * @param {Record<string, unknown>} [args]
 */
async function call(client, name, args = {}) {
	const res = await client.callTool({ name, arguments: args });
	const first = /** @type {{ content: Array<{ text?: string }> }} */ (res)
		.content[0];
	const text = first.text ?? "";
	let json = null;
	try {
		json = JSON.parse(text);
	} catch {
		json = null;
	}
	return { text, json, isError: res.isError === true };
}

/**
 * Sends one request through the MCP tool, so the flow is recorded and
 * searchable exactly like a real agent's traffic.
 * @param {Client} client
 * @param {number} port
 * @param {string} path
 */
async function send(client, port, path = "/") {
	const raw = `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`;
	const out = await call(client, "send_request", {
		request_b64: Buffer.from(raw, "latin1").toString("base64"),
		scheme: "http",
		port,
	});
	return /** @type {{ flow_id: number, status: number }} */ (out.json);
}

describe("the MCP tool set", () => {
	it("exposes exactly the expected tools", async () => {
		const { client } = await makeClient();
		const { tools } = await client.listTools();
		expect(tools.map((t) => t.name).sort()).toEqual(EXPECTED_TOOLS);
		await client.close();
	});

	it("documents every tool", async () => {
		const doc = readFileSync(
			join(import.meta.dirname, "..", "docs", "mcp.md"),
			"utf8",
		);
		const missing = EXPECTED_TOOLS.filter((name) => !doc.includes(name));
		expect(missing).toEqual([]);
	});
});

describe("read tools", () => {
	it("list_flows lists metadata and honours its filters", async () => {
		const port = await origin();
		const { client, db } = await makeClient();
		await send(client, port, "/");

		const all = await call(client, "list_flows");
		expect(all.isError).toBe(false);
		const rows = /** @type {Array<Record<string, unknown>>} */ (all.json);
		expect(rows.length).toBeGreaterThan(0);
		// metadata only — no wire bytes
		expect(rows[0].req_head).toBeUndefined();
		expect(rows[0].host).toBe("127.0.0.1");

		const filtered = await call(client, "list_flows", {
			source: "agent",
			host: "127.0.0.1",
			in_scope: true,
		});
		expect(
			/** @type {Array<Record<string, unknown>>} */ (filtered.json).length,
		).toBe(rows.length);
		expect(listFlows(db).length).toBe(rows.length);
		await client.close();
	});

	it("search_flows finds a body recorded by the sender", async () => {
		const port = await origin();
		const { client } = await makeClient();
		await send(client, port, "/data");

		const hit = await call(client, "search_flows", { q: "needle" });
		expect(hit.isError).toBe(false);
		expect(/** @type {unknown[]} */ (hit.json).length).toBeGreaterThan(0);

		const miss = await call(client, "search_flows", { q: "no-such-token" });
		expect(/** @type {unknown[]} */ (miss.json)).toHaveLength(0);
		await client.close();
	});

	it("get_flow returns the heads and get_flow_body the body", async () => {
		const port = await origin();
		const { client } = await makeClient();
		const { flow_id } = await send(client, port, "/data");

		const flow = await call(client, "get_flow", { id: flow_id });
		expect(flow.isError).toBe(false);
		const detail = /** @type {Record<string, unknown>} */ (flow.json);
		expect(detail.req_head_b64).toBeTypeOf("string");
		expect(detail.res_head_b64).toBeTypeOf("string");

		const body = await call(client, "get_flow_body", {
			id: flow_id,
			side: "res",
		});
		expect(body.isError).toBe(false);
		expect(body.text).toContain("needle");

		const missing = await call(client, "get_flow", { id: 999999 });
		expect(missing.isError).toBe(true);
		await client.close();
	});

	it("get_sitemap groups the recorded traffic", async () => {
		const port = await origin();
		const { client } = await makeClient();
		await send(client, port, "/page2");

		const site = await call(client, "get_sitemap");
		const rows = /** @type {Array<Record<string, unknown>>} */ (site.json);
		expect(rows.length).toBeGreaterThan(0);
		expect(rows[0].host).toBe("127.0.0.1");
		expect(rows[0].method).toBe("GET");
		expect(rows[0].count).toBeGreaterThan(0);
		await client.close();
	});

	it("get_endpoint_context returns insertion points and forms", async () => {
		const port = await origin();
		const { client } = await makeClient();
		const { flow_id } = await send(client, port, "/");

		const ctx = await call(client, "get_endpoint_context", { flow_id });
		expect(ctx.isError).toBe(false);
		const parsed = JSON.parse(ctx.text);
		expect(parsed.forms.length).toBeGreaterThan(0);
		expect(parsed.forms[0].method).toBe("POST");
		expect(parsed.forms[0].action).toBe("/login");
		// captured values stay out of the context
		expect(ctx.text).not.toContain('passw":"');
		// the hints must name the tool that can actually build the probe
		expect(parsed.probe.point_hint).toContain("mutate_flow");
		expect(parsed.probe.form_hint).toContain("mutate_flow");
		await client.close();
	});

	it("compare diffs two stored messages", async () => {
		const port = await origin();
		const { client } = await makeClient();
		const a = await send(client, port, "/");
		const b = await send(client, port, "/page2");

		const diff = await call(client, "compare", {
			a_flow_id: a.flow_id,
			a_side: "req",
			b_flow_id: b.flow_id,
			b_side: "req",
		});
		expect(diff.isError).toBe(false);
		const parsed =
			/** @type {{ summary: { equal: boolean, changed: number } }} */ (
				diff.json
			);
		expect(parsed.summary.equal).toBe(false);
		expect(parsed.summary.changed).toBeGreaterThan(0);
		await client.close();
	});

	it("export_request writes curl and python", async () => {
		const port = await origin();
		const { client } = await makeClient();
		const { flow_id } = await send(client, port, "/");

		const curl = await call(client, "export_request", {
			flow_id,
			format: "curl",
		});
		expect(curl.isError).toBe(false);
		expect(curl.text).toContain("curl");

		const python = await call(client, "export_request", {
			flow_id,
			format: "python",
		});
		expect(python.text).toContain("requests");
		await client.close();
	});

	it("decode transforms text", async () => {
		const { client } = await makeClient();
		const b64 = await call(client, "decode", {
			op: "base64",
			direction: "decode",
			input: Buffer.from("hello", "utf8").toString("base64"),
		});
		expect(b64.isError).toBe(false);
		expect(b64.text).toContain("hello");

		const url = await call(client, "decode", {
			op: "url",
			direction: "encode",
			input: "a b&c",
		});
		expect(url.text).toContain("a%20b%26c");
		await client.close();
	});

	it("list_scope_rules returns the configured rules", async () => {
		const { client } = await makeClient();
		const rules = await call(client, "list_scope_rules");
		const rows = /** @type {Array<Record<string, unknown>>} */ (rules.json);
		expect(rows).toHaveLength(1);
		expect(rows[0].kind).toBe("include");
		expect(rows[0].host_regex).toBe("127\\.0\\.0\\.1");
		await client.close();
	});

	it("run_passive_scan stores findings and list_passive_findings reads them", async () => {
		const port = await origin();
		const { client } = await makeClient();
		const { flow_id } = await send(client, port, "/");

		const scan = await call(client, "run_passive_scan", { ids: [flow_id] });
		expect(scan.isError).toBe(false);
		const parsed = /** @type {{ scanned: number }} */ (scan.json);
		expect(parsed.scanned).toBe(1);

		const findings = await call(client, "list_passive_findings");
		const rows = /** @type {Array<Record<string, unknown>>} */ (findings.json);
		expect(rows.length).toBeGreaterThan(0);
		expect(
			rows.some((row) => row.check_id === "missing-content-security-policy"),
		).toBe(true);

		const filtered = await call(client, "list_passive_findings", {
			check_id: "missing-content-security-policy",
			severity: "medium",
		});
		expect(/** @type {unknown[]} */ (filtered.json).length).toBeGreaterThan(0);
		await client.close();
	});
});

describe("traffic tools", () => {
	it("send_request sends, records and audits", async () => {
		const port = await origin();
		const { client, db } = await makeClient();
		const before = listFlows(db).length;

		const raw = `GET / HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`;
		const out = await call(client, "send_request", {
			request_b64: Buffer.from(raw, "latin1").toString("base64"),
			scheme: "http",
			port,
		});
		expect(out.isError).toBe(false);
		expect(out.json.status).toBe(200);
		expect(listFlows(db).length).toBe(before + 1);
		expect(
			listAuditEntries(db).some((entry) => entry.action === "mcp-send"),
		).toBe(true);
		await client.close();
	});

	it("send_request dispatches hooks through the MCP production path", async () => {
		const port = await origin();
		const { client, db } = await makeClient();
		const hooks = new HookRegistry({ db });
		hooks.add({
			name: "request-watch",
			event: "on_request",
			url: "http://127.0.0.1:9/hook",
		});
		hooks.add({
			name: "response-watch",
			event: "on_response",
			url: "http://127.0.0.1:9/hook",
		});
		/** @type {Array<Record<string, any>>} */
		const seen = [];
		/** @param {Record<string, any>} payload */
		const listener = (payload) => seen.push(payload);
		bus.on("hook", listener);
		cleanups.push(async () => {
			bus.off("hook", listener);
		});
		const raw = `GET / HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`;
		const out = await call(client, "send_request", {
			request_b64: Buffer.from(raw, "latin1").toString("base64"),
			scheme: "http",
			port,
		});
		expect(out.isError).toBe(false);
		const deadline = Date.now() + 2000;
		while (seen.length < 2 && Date.now() < deadline) {
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		expect(seen.map((event) => event.event)).toEqual([
			"on_request",
			"on_response",
		]);
		await client.close();
	});

	it("send_request refuses an out-of-scope target", async () => {
		const { client, db } = await makeClient({ hostRegex: "lab\\.test" });
		const raw = "GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n";
		const out = await call(client, "send_request", {
			request_b64: Buffer.from(raw, "latin1").toString("base64"),
			scheme: "http",
		});
		expect(out.isError).toBe(true);
		expect(out.text.startsWith("out-of-scope")).toBe(true);
		expect(listFlows(db)).toHaveLength(0);
		await client.close();
	});

	it("crawl_target discovers the site's own links", async () => {
		const port = await origin();
		const { client, db } = await makeClient();
		const out = await call(client, "crawl_target", {
			target_url: `http://127.0.0.1:${port}/`,
			max_depth: 2,
			max_pages: 10,
		});
		expect(out.isError).toBe(false);
		const parsed =
			/** @type {{ crawled: number, results: Array<{ url: string }> }} */ (
				out.json
			);
		expect(parsed.crawled).toBeGreaterThan(1);
		expect(parsed.results.some((row) => row.url.endsWith("/page2"))).toBe(true);
		// the crawl is recorded like any other traffic
		expect(listFlows(db).length).toBe(parsed.crawled);
		await client.close();
	});

	it("crawl_target counts failed attempts toward max_pages", async () => {
		const port = await deadLinkOrigin();
		const { client, db } = await makeClient();
		const out = await call(client, "crawl_target", {
			target_url: `http://127.0.0.1:${port}/`,
			max_depth: 2,
			max_pages: 2,
		});
		expect(out.isError).toBe(false);
		expect(out.json.attempted).toBe(2);
		expect(out.json.crawled).toBe(1);
		expect(out.json.errors).toHaveLength(1);
		const targets = listFlows(db).map((flow) => flow.target);
		expect(targets).toContain("/dead1");
		expect(targets).not.toContain("/dead2");
		await client.close();
	});

	it("save_poc_to_repeater parks the request without sending it", async () => {
		const port = await origin();
		const { client, db } = await makeClient();
		const before = listFlows(db).length;
		const raw = `GET /poc?id=1' HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`;

		const out = await call(client, "save_poc_to_repeater", {
			name: "SQLi ?id",
			request_b64: Buffer.from(raw, "latin1").toString("base64"),
			scheme: "http",
			notes: "quote probe",
		});
		expect(out.isError).toBe(false);
		const parsed = /** @type {{ sent: boolean, poc_id: number }} */ (out.json);
		expect(parsed.sent).toBe(false);
		// nothing was sent — no flow was recorded
		expect(listFlows(db).length).toBe(before);
		await client.close();
	});
});

describe("verdict rule catalog tool", () => {
	it("list_verdict_rules exposes the versioned rules read-only", async () => {
		const { client, db } = await makeClient();
		const before = listFlows(db).length;
		const out = await call(client, "list_verdict_rules", {});
		expect(out.isError).toBe(false);
		const parsed = /** @type {{ rules: Array<Record<string, unknown>> }} */ (
			out.json
		);
		expect(parsed.rules.length).toBeGreaterThan(0);
		expect(parsed.rules[0]).toMatchObject({
			id: "response-differential",
			version: 1,
			class: "differential",
		});
		// read-only: no flows were recorded, no audit entry was written
		expect(listFlows(db).length).toBe(before);
		await client.close();
	});
});

describe("extension discovery tools", () => {
	/** @param {import("better-sqlite3").Database} db */
	function installFixture(db) {
		const { privateKey } = generateKeyPairSync("ed25519");
		const dir = mkdtempSync(join(tmpdir(), "bc-ext-mcp-"));
		cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
		const bundle = join(dir, "bundle");
		writeExtensionBundle(bundle, {
			manifest: {
				schema: "extension-manifest@1",
				id: "jwt-replay",
				name: "JWT replay helper",
				version: "1.2.0",
				entry: "main.js",
				capabilities: {
					tools: ["get_flow", "search_flows"],
					network_class: "read",
				},
				budgets: {
					wall_clock_ms: 5000,
					max_tool_calls: 20,
					max_sends: 5,
					max_output_bytes: 65536,
				},
			},
			files: { "main.js": "export async function run() { return {}; }\n" },
			signingKeyPem: privateKey
				.export({ format: "pem", type: "pkcs8" })
				.toString(),
		});
		return installExtensionFromBundle(db, {
			bundleDir: bundle,
			extensionsDir: join(dir, "managed"),
			installedBy: "test",
		});
	}

	it("list_extensions reads the registry with metadata only", async () => {
		const { client, db } = await makeClient();
		await installFixture(db);
		const before = listFlows(db).length;

		const out = await call(client, "list_extensions", {});
		expect(out.isError).toBe(false);
		const parsed =
			/** @type {{ extensions: Array<Record<string, unknown>> }} */ (out.json);
		expect(parsed.extensions).toHaveLength(1);
		expect(parsed.extensions[0]).toMatchObject({
			id: "jwt-replay",
			version: "1.2.0",
			enabled: false,
			signature_status: "verified",
			tools: ["get_flow", "search_flows"],
			network_class: "read",
		});
		// metadata only: no bundle paths, no code
		expect(out.text).not.toContain("bundle_dir");
		expect(out.text).not.toContain("main.js");
		// read-only: no flows, no audit entries
		expect(listFlows(db).length).toBe(before);
		await client.close();
	});

	it("get_extension_manifest returns the full capability document", async () => {
		const { client, db } = await makeClient();
		await installFixture(db);

		const out = await call(client, "get_extension_manifest", {
			extension_id: "jwt-replay",
		});
		expect(out.isError).toBe(false);
		const parsed = /** @type {Record<string, any>} */ (out.json);
		expect(parsed.extension_id).toBe("jwt-replay");
		expect(parsed.manifest.schema).toBe("extension-manifest@1");
		expect(parsed.manifest.capabilities.tools).toEqual([
			"get_flow",
			"search_flows",
		]);
		expect(parsed.manifest_hash).toMatch(/^[0-9a-f]{64}$/);

		const missing = await call(client, "get_extension_manifest", {
			extension_id: "nope",
		});
		expect(missing.isError).toBe(true);
		expect(missing.text.startsWith("unknown-extension")).toBe(true);
		await client.close();
	});
});
describe("mutation tool", () => {
	it("mutate_flow builds the bytes and sends nothing", async () => {
		const port = await origin();
		const { client, db } = await makeClient();
		const before = listFlows(db).length;

		const raw = `GET /search?q=hello HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`;
		const sent = await call(client, "send_request", {
			request_b64: Buffer.from(raw, "latin1").toString("base64"),
			scheme: "http",
			port,
		});
		const flowId = /** @type {{ flow_id: number }} */ (sent.json).flow_id;

		const out = await call(client, "mutate_flow", {
			flow_id: flowId,
			mutation: { op: "set_point", point_id: "query.q", value: "1' OR 1=1--" },
		});
		expect(out.isError).toBe(false);
		const parsed = /** @type {{ request_b64: string, sent: boolean }} */ (
			out.json
		);
		expect(parsed.sent).toBe(false);
		expect(
			Buffer.from(parsed.request_b64, "base64").toString("latin1"),
		).toContain("q=1%27+OR+1%3D1--");
		// the mutation itself sent nothing
		expect(listFlows(db).length).toBe(before + 1);
		await client.close();
	});
});

describe("discovery tools", () => {
	it("check_scope answers with the verdict and the rules", async () => {
		const { client } = await makeClient();
		const inside = await call(client, "check_scope", {
			url: "http://127.0.0.1/admin",
		});
		expect(inside.json.in_scope).toBe(true);
		expect(/** @type {unknown[]} */ (inside.json.rules)).toHaveLength(1);

		const outside = await call(client, "check_scope", { host: "evil.test" });
		expect(outside.json.in_scope).toBe(false);
		await client.close();
	});

	it("list_audit_entries lists what happened", async () => {
		const port = await origin();
		const { client } = await makeClient();
		await send(client, port, "/");

		const out = await call(client, "list_audit_entries");
		const rows = /** @type {Array<Record<string, unknown>>} */ (out.json);
		expect(rows.some((row) => row.action === "mcp-send")).toBe(true);

		const filtered = await call(client, "list_audit_entries", {
			action: "mcp-send",
			actor: "agent",
		});
		expect(/** @type {unknown[]} */ (filtered.json).length).toBeGreaterThan(0);
		await client.close();
	});

	it("list_oast_payloads and list_oast_interactions correlate a callback", async () => {
		const { client, db } = await makeClient();
		const tokenId = createOastToken(db, { token: "tok-1", note: "blind SSRF" });
		addOastInteraction(db, {
			token: "tok-1",
			tokenId,
			remoteAddr: "10.0.0.9",
			method: "GET",
			path: "/tok-1",
			headers: [{ name: "user-agent", value: "curl" }],
			body: Buffer.from("ping"),
		});

		const payloads = await call(client, "list_oast_payloads");
		expect(
			/** @type {Array<Record<string, unknown>>} */ (payloads.json)[0].token,
		).toBe("tok-1");

		const interactions = await call(client, "list_oast_interactions");
		const rows = /** @type {Array<Record<string, unknown>>} */ (
			interactions.json
		);
		expect(rows).toHaveLength(1);
		expect(rows[0].known).toBe(true);
		expect(rows[0].body_text).toBe("ping");
		await client.close();
	});

	it("list_dom_sinks and list_browser_events return what was reported", async () => {
		const { client, db } = await makeClient();
		addDomSinkEvent(db, {
			sink: "innerHTML",
			target: "#result",
			pageUrl: "http://127.0.0.1/search?q=1",
			value: "1<script>",
			valueLen: 10,
		});
		recordBrowserEvent(db, {
			kind: "correlation",
			tabId: "tab-1",
			resourceType: "xhr",
			url: "http://127.0.0.1/api/items",
			confidence: 0.8,
		});

		const sinks = await call(client, "list_dom_sinks");
		expect(
			/** @type {Array<Record<string, unknown>>} */ (sinks.json)[0].sink,
		).toBe("innerHTML");

		const events = await call(client, "list_browser_events");
		expect(
			/** @type {Array<Record<string, unknown>>} */ (events.json)[0].tab_id,
		).toBe("tab-1");
		await client.close();
	});

	it("list_macros keeps the credentials out", async () => {
		const { client, db } = await makeClient();
		createMacro(db, {
			name: "login",
			requestB64: Buffer.from(
				"POST /login HTTP/1.1\r\nHost: lab\r\nCookie: s=secret\r\n\r\n",
			).toString("base64"),
			extractions: [{ name: "csrf", pattern: "csrf=(\\w+)" }],
		});
		db.prepare('UPDATE macro SET tokens = \'{"csrf":"abc123"}\'').run();

		const out = await call(client, "list_macros");
		const rows = /** @type {Array<Record<string, unknown>>} */ (out.json);
		expect(rows[0].name).toBe("login");
		expect(rows[0].token_names).toEqual(["csrf"]);
		expect(out.text).not.toContain("abc123");
		expect(out.text).not.toContain("request_b64");
		await client.close();
	});

	it("list_intruder_jobs and get_intruder_results expose the run", async () => {
		const { client, db } = await makeClient();
		const jobId = createIntruderJob(db, {
			state: "done",
			mode: "sniper",
			scheme: "http",
			host: "127.0.0.1",
			port: 80,
			method: "GET",
			target: "/search?q=\xA7",
			templateB64: Buffer.from("GET /search?q=\xA7 HTTP/1.1\r\n\r\n").toString(
				"base64",
			),
			positions: 1,
			payloadCount: 2,
			config: {},
			processors: {},
			payloads: [],
			total: 2,
		});
		addIntruderResult(db, {
			jobId,
			seq: 1,
			position: 1,
			payload: "admin",
			status: 200,
			resLen: 120,
			diff: 12,
			matched: true,
		});
		addIntruderResult(db, {
			jobId,
			seq: 2,
			position: 1,
			payload: "guest",
			status: 200,
			resLen: 100,
			matched: false,
		});

		const jobs = await call(client, "list_intruder_jobs");
		const jobRows = /** @type {Array<Record<string, unknown>>} */ (jobs.json);
		expect(jobRows).toHaveLength(1);
		expect(jobRows[0].target).toBe("/search?q=\xA7");
		expect(jobs.text).not.toContain("template_b64");

		const results = await call(client, "get_intruder_results", {
			job_id: jobId,
		});
		expect(/** @type {unknown[]} */ (results.json)).toHaveLength(2);

		const matched = await call(client, "get_intruder_results", {
			job_id: jobId,
			matched_only: true,
		});
		const matchedRows = /** @type {Array<Record<string, unknown>>} */ (
			matched.json
		);
		expect(matchedRows).toHaveLength(1);
		expect(matchedRows[0].payload).toBe("admin");
		await client.close();
	});
});
