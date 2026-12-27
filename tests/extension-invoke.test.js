// Phase 4.1 Stage 4.1.3 — the invoke_extension MCP tool: manifest authority,
// read-class method enforcement, budgets, freeze, scope, audit, redaction.
// Every test drives a real sandbox child through the in-memory MCP transport
// (the same topology as tests/mcp-all-tools.test.js) and a real local origin.
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { createMcpServer } from "../engine/api/mcp_server.js";
import {
	enableExtension,
	installExtensionFromBundle,
	writeExtensionBundle,
} from "../engine/extension/index.js";
import { freezeEngine, thawEngine } from "../engine/pipeline/kill.js";
import { listFlows, openDb } from "../engine/store/repo.js";

/** @type {Array<() => Promise<void>>} */
const cleanups = [];
/** @type {string[]} */
const tempDirs = [];
afterEach(async () => {
	for (const cleanup of cleanups.reverse()) await cleanup();
	cleanups.length = 0;
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
	tempDirs.length = 0;
});

/**
 * A local origin counting requests, with method + path in the response.
 * @returns {Promise<{ port: number, count: () => number }>}
 */
async function origin() {
	let hits = 0;
	const server = http.createServer((req, res) => {
		hits++;
		res.writeHead(200, { "content-type": "text/plain" });
		res.end(`${req.method} ${req.url}`);
	});
	await new Promise((resolve) =>
		server.listen(0, "127.0.0.1", () => resolve(undefined)),
	);
	cleanups.push(async () => {
		server.closeAllConnections?.();
		await new Promise((resolve) => server.close(resolve));
	});
	return {
		port: /** @type {import("node:net").AddressInfo} */ (server.address()).port,
		count: () => hits,
	};
}

/**
 * @param {{ manifest?: Record<string, unknown>, code?: string, standalone?: boolean }} [opts]
 */
async function makeClient(opts = {}) {
	const db = openDb(":memory:");
	db.prepare(
		`INSERT INTO scope_rule (kind, host_regex, path_regex, enabled, note)
		 VALUES ('include', '127[.]0[.]0[.]1', NULL, 1, 'test lab')`,
	).run();
	const server = createMcpServer({
		db,
		blobStore: null,
		...(opts.standalone === true ? { standalone: true } : {}),
	});
	const client = new Client({ name: "test", version: "0.0.0" });
	const [clientT, serverT] = InMemoryTransport.createLinkedPair();
	await server.connect(serverT);
	await client.connect(clientT);
	if (opts.manifest !== undefined || opts.code !== undefined) {
		installFixture(db, opts.manifest, opts.code);
		enableExtension(db, "smoke-ext");
	}
	return { client, db };
}

/**
 * Installs one signed extension (default: a read-class helper allowed
 * get_flow + list_flows + send_request, returning list_flows output).
 * @param {import("better-sqlite3").Database} db
 * @param {Record<string, unknown>} [manifestOverride]
 * @param {string} [code]
 */
function installFixture(db, manifestOverride = {}, code) {
	const { privateKey } = generateKeyPairSync("ed25519");
	const dir = mkdtempSync(join(tmpdir(), "bc-ext-invoke-"));
	tempDirs.push(dir);
	/** @type {Record<string, unknown>} */
	const manifest = {
		schema: "extension-manifest@1",
		id: "smoke-ext",
		name: "Smoke extension",
		version: "1.0.0",
		entry: "main.js",
		capabilities: {
			tools: ["get_flow", "list_flows", "send_request"],
			network_class: "read",
		},
		budgets: {
			wall_clock_ms: 10000,
			max_tool_calls: 50,
			max_sends: 5,
			max_output_bytes: 65536,
		},
		...manifestOverride,
	};
	const bundle = join(dir, "bundle");
	writeExtensionBundle(bundle, {
		manifest,
		files: {
			// the sandbox entry is a plain script (top-level return allowed),
			// not an ESM module — it runs wrapped in an async function
			"main.js": code ?? "return await bc.list_flows({ limit: 10 });\n",
		},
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

/** Builds a request_b64 the child can pass to bc.send_request. */
const REQ_HELPER =
	"function b64(s) { return Buffer.from(s + '\\r\\nHost: ' + HOST + '\\r\\nConnection: close\\r\\n\\r\\n').toString('base64'); }\n";

/**
 * Calls a tool and returns text + parsed JSON + isError.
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

describe("invoke_extension", () => {
	it("answers a typed capability error in standalone mode", async () => {
		const { client } = await makeClient({ standalone: true });
		const out = await call(client, "invoke_extension", { extension_id: "x" });
		expect(out.isError).toBe(true);
		expect(out.text).toContain("capability-unavailable");
		await client.close();
	});

	it("refuses unknown, disabled, and frozen extensions before spawning a child", async () => {
		const { client, db } = await makeClient();
		installFixture(db);
		const unknown = await call(client, "invoke_extension", {
			extension_id: "nope",
		});
		expect(unknown.isError).toBe(true);
		expect(unknown.text.startsWith("unknown-extension")).toBe(true);

		const disabled = await call(client, "invoke_extension", {
			extension_id: "smoke-ext",
		});
		expect(disabled.isError).toBe(true);
		expect(disabled.text.startsWith("extension-disabled")).toBe(true);

		freezeEngine(db, { level: "network", by: "test" });
		enableExtension(db, "smoke-ext");
		const frozen = await call(client, "invoke_extension", {
			extension_id: "smoke-ext",
		});
		expect(frozen.isError).toBe(true);
		expect(frozen.text.startsWith("extension-frozen")).toBe(true);
		thawEngine(db);
		await client.close();
	});

	it("runs the entry with the manifest-filtered facade and audits it", async () => {
		const { client, db } = await makeClient();
		installFixture(db);
		enableExtension(db, "smoke-ext");

		const out = await call(client, "invoke_extension", {
			extension_id: "smoke-ext",
			arguments: { note: "hello" },
		});
		expect(out.isError).toBe(false);
		const parsed = /** @type {Record<string, any>} */ (out.json);
		expect(parsed.ok).toBe(true);
		expect(parsed.extension).toBe("smoke-ext@1.0.0");
		expect(parsed.result.ok).toBe(true);
		expect(Array.isArray(parsed.result.data)).toBe(true);
		expect(parsed.stats.tool_calls).toBe(1);

		const audits = /** @type {Array<{ action: string }>} */ (
			db
				.prepare(
					"SELECT action FROM audit_log WHERE action = 'mcp-invoke-extension'",
				)
				.all()
		);
		expect(audits).toHaveLength(1);
		await client.close();
	});

	it("refuses a facade call outside the manifest before dispatch", async () => {
		const { client, db } = await makeClient();
		installFixture(
			db,
			undefined,
			[
				"const inside = await bc.list_flows({ limit: 5 });",
				"const outside = await bc.list_audit_entries({ limit: 5 });",
				"return { inside_ok: inside.ok, outside_ok: outside.ok, outside_error: outside.error };",
				"",
			].join("\n") + REQ_HELPER.replaceAll("HOST", JSON.stringify("127.0.0.1")),
		);
		enableExtension(db, "smoke-ext");

		const out = await call(client, "invoke_extension", {
			extension_id: "smoke-ext",
		});
		expect(out.isError).toBe(false);
		const parsed = /** @type {Record<string, any>} */ (out.json);
		expect(parsed.ok).toBe(true);
		expect(parsed.result.inside_ok).toBe(true);
		expect(parsed.result.outside_ok).toBe(false);
		expect(parsed.result.outside_error).toContain("not-in-manifest");
		// the refusal was mediated (isError reply, no mirror dispatch): the
		// stats count both mediated interactions, the refusal cost no send
		expect(parsed.stats.tool_calls).toBe(2);
		await client.close();
	});

	it("a read-class extension may send GET but not POST", async () => {
		const { port, count } = await origin();
		const { client, db } = await makeClient();
		installFixture(
			db,
			undefined,
			[
				"const good = await bc.send_request({",
				`  request_b64: b64('GET /probe?ok=1 HTTP/1.1'), scheme: 'http', port: ${port},`,
				"});",
				"const refused = await bc.send_request({",
				`  request_b64: b64('POST /login HTTP/1.1'), scheme: 'http', port: ${port},`,
				"});",
				"return { good_ok: good.ok, good_status: good.data?.status, refused_ok: refused.ok, refused_error: refused.error };",
				"",
			].join("\n") + REQ_HELPER.replaceAll("HOST", JSON.stringify("127.0.0.1")),
		);
		enableExtension(db, "smoke-ext");

		const out = await call(client, "invoke_extension", {
			extension_id: "smoke-ext",
		});
		expect(out.isError).toBe(false);
		const parsed = /** @type {Record<string, any>} */ (out.json);
		expect(parsed.ok).toBe(true);
		expect(parsed.result.good_ok).toBe(true);
		expect(parsed.result.good_status).toBe(200);
		expect(parsed.result.refused_ok).toBe(false);
		expect(parsed.result.refused_error).toContain("extension-read-class");
		// exactly one request reached the origin: the refusal was pre-dispatch
		expect(count()).toBe(1);
		expect(listFlows(db)).toHaveLength(1);
		await client.close();
	});

	it("refuses a write-class extension with a typed prerequisite error", async () => {
		const { client, db } = await makeClient({
			manifest: {
				capabilities: { tools: ["send_request"], network_class: "write" },
			},
		});
		const out = await call(client, "invoke_extension", {
			extension_id: "smoke-ext",
		});
		expect(out.isError).toBe(true);
		expect(out.text.startsWith("extension-network-class-unavailable")).toBe(
			true,
		);
		expect(listFlows(db)).toHaveLength(0);
		await client.close();
	});

	it("budgets cut the run and are reported", async () => {
		const { client } = await makeClient({
			manifest: {
				budgets: {
					wall_clock_ms: 2000,
					max_tool_calls: 3,
					max_sends: 0,
					max_output_bytes: 65536,
				},
			},
			code: "while (true) { await bc.list_flows({ limit: 1 }); }\n",
		});
		const out = await call(client, "invoke_extension", {
			extension_id: "smoke-ext",
		});
		expect(out.isError).toBe(false);
		const parsed = /** @type {Record<string, any>} */ (out.json);
		expect(parsed.ok).toBe(false);
		expect(parsed.stats.cut).toBe(true);
		expect(String(parsed.stats.cut_reason)).toContain("budget exhausted");
		await client.close();
	});

	it("an out-of-scope send opens no socket and records no flow", async () => {
		const { client, db } = await makeClient();
		installFixture(
			db,
			undefined,
			[
				"const refused = await bc.send_request({",
				"  request_b64: b64('GET / HTTP/1.1'), scheme: 'http',",
				"});",
				"return { refused_ok: refused.ok, refused_error: refused.error };",
				"",
			].join("\n") + REQ_HELPER.replaceAll("HOST", JSON.stringify("evil.test")),
		);
		enableExtension(db, "smoke-ext");
		const out = await call(client, "invoke_extension", {
			extension_id: "smoke-ext",
		});
		expect(out.isError).toBe(false);
		const parsed = /** @type {Record<string, any>} */ (out.json);
		expect(parsed.result.refused_ok).toBe(false);
		expect(parsed.result.refused_error).toContain("out-of-scope");
		expect(listFlows(db)).toHaveLength(0);
		await client.close();
	});

	it("output crossing the egress boundary is redacted", async () => {
		const { client } = await makeClient({
			code: "return { token: 'AKIAIOSFODNN7EXAMPLE' };\n",
		});
		const out = await call(client, "invoke_extension", {
			extension_id: "smoke-ext",
		});
		expect(out.isError).toBe(false);
		const parsed = /** @type {Record<string, any>} */ (out.json);
		expect(JSON.stringify(parsed.result)).not.toContain("AKIAIOSFODNN7EXAMPLE");
		expect(Array.isArray(parsed.redacted)).toBe(true);
		await client.close();
	});
});
