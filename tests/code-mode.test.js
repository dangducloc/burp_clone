// Code mode (docs/code-mode.md): the sandboxed run_code tool end to end.
//
// Every test drives the real tool over the in-memory MCP transport, which
// spawns a real sandbox child process (`node --permission … child.js`) —
// so the assertions cover the whole path: script → IPC → mirror server →
// engine → back. The guards proven here mirror the design's layers:
// budgets by arithmetic, sandbox isolation, scope inside scripts, audit.
import http from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { createMcpServer } from "../engine/api/mcp_server.js";
import { listAuditEntries, listFlows, openDb } from "../engine/store/repo.js";

/** @type {Array<() => Promise<void>>} */
const cleanups = [];
afterEach(async () => {
	for (const c of cleanups.reverse()) await c();
	cleanups.length = 0;
});

/**
 * A minimal local origin to send against.
 * @param {number} [delayMs] optional response delay for cancellation tests
 * @returns {Promise<number>} the port
 */
async function origin(delayMs = 0) {
	const server = http.createServer((_req, res) => {
		const answer = () =>
			res.socket?.end(
				Buffer.from(
					"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 2\r\n\r\nok",
					"latin1",
				),
			);
		if (delayMs > 0) setTimeout(answer, delayMs);
		else answer();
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
 * @param {{
 *   hostRegex?: string,
 *   codeMode?: Partial<import("../engine/api/code_mode/runtime.js").CodeModeCaps>,
 * }} [opts]
 */
async function makeClient({ hostRegex = "127\\.0\\.0\\.1", codeMode } = {}) {
	const db = openDb(":memory:");
	db.prepare(
		`INSERT INTO scope_rule (kind, host_regex, path_regex, enabled, note)
		 VALUES ('include', ?, NULL, 1, 'test lab')`,
	).run(hostRegex);
	const server = createMcpServer({ db, blobStore: null, codeMode });
	const clientSide = new Client({ name: "test", version: "0.0.0" });
	const [clientT, serverT] = InMemoryTransport.createLinkedPair();
	await server.connect(serverT);
	await clientSide.connect(clientT);
	return { client: clientSide, db };
}

/**
 * Calls run_code and returns its full JSON payload.
 * @param {Client} client
 * @param {string} code
 * @param {Record<string, unknown>} [args]
 */
async function runCode(client, code, args = {}) {
	const res = await client.callTool({
		name: "run_code",
		arguments: { code, ...args },
	});
	const text =
		/** @type {{ content: Array<{ text?: string }> }} */ (res).content[0]
			.text ?? "";
	// the SDK only sets isError on protocol-level failure
	expect(res.isError ?? false).toBe(false);
	return /** @type {Record<string, any>} */ (JSON.parse(text));
}

/**
 * Sends one request through the facade (inside a script) and returns the
 * facade result.
 * @param {Client} client
 * @param {number} port
 */
async function facadeSend(client, port) {
	const payload = await runCode(
		client,
		`const r = await bc.send_request({
			request_b64: Buffer.from("GET / HTTP/1.1\\r\\nHost: 127.0.0.1:${port}\\r\\n\\r\\n", "latin1").toString("base64"),
			scheme: "http",
			port: ${port},
		});
		return r;`,
	);
	return payload;
}

describe("code mode", () => {
	it("get_code_api documents every tool on the mirror", async () => {
		const { client } = await makeClient();
		const res = await client.callTool({ name: "get_code_api" });
		const text =
			/** @type {{ content?: Array<{ text?: string }> }} */ (res).content?.[0]
				?.text ?? "{}";
		const { api } = /** @type {{ api: string }} */ (JSON.parse(text));
		expect(api).toContain("bc.send_request(args)");
		expect(api).toContain("bc.list_flows(args)");
		expect(api).toContain("bc.check_scope(args)");
		// the facade maps 1:1 to the guarded tool set, minus code mode itself
		expect(api).not.toContain("bc.run_code(");
		await client.close();
	});

	it("runs a script that calls the facade and returns a value", async () => {
		const { client } = await makeClient();
		const payload = await runCode(
			client,
			`const scope = await bc.check_scope({ url: "http://127.0.0.1/admin" });
			 if (!scope.ok) return { failed: scope.error };
			 return { in_scope: scope.data.in_scope, rules: scope.data.rules.length };`,
		);
		expect(payload.ok).toBe(true);
		expect(payload.result).toEqual({ in_scope: true, rules: 1 });
		expect(payload.stats.tool_calls).toBe(1);
		expect(payload.stats.send_calls).toBe(0);
		expect(payload.stats.cut).toBe(false);
		expect(payload.logs).toEqual([]);
		await client.close();
	});

	it("facade calls return tool failures instead of throwing", async () => {
		const { client } = await makeClient();
		const payload = await runCode(
			client,
			`const missing = await bc.get_flow({ id: 999999 });
			 const noTool = await bc.no_such_tool({});
			 return { missing: missing.ok, noTool: noTool.ok, err: noTool.error.slice(0, 30) };`,
		);
		expect(payload.ok).toBe(true);
		expect(payload.result.missing).toBe(false);
		expect(payload.result.noTool).toBe(false);
		expect(payload.result.err).toBeTruthy();
		await client.close();
	});

	it("sends through the facade are recorded and audited like any other", async () => {
		const port = await origin();
		const { client, db } = await makeClient();
		const payload = await facadeSend(client, port);

		expect(payload.ok).toBe(true);
		expect(payload.result.ok).toBe(true);
		expect(payload.result.data.status).toBe(200);
		expect(payload.stats.send_calls).toBe(1);
		expect(listFlows(db)).toHaveLength(1);
		const audit = listAuditEntries(db);
		expect(audit.some((e) => e.action === "mcp-send")).toBe(true);
		expect(audit.some((e) => e.action === "mcp-run-code")).toBe(true);
		const requestAudit = audit.find((e) => e.action === "network-request");
		expect(requestAudit).toBeDefined();
		expect(requestAudit?.flow_id).toBe(listFlows(db)[0]?.id);
		expect(requestAudit?.params).toContain('"run_id"');
		await client.close();
	});

	it("an out-of-scope send inside a script is refused by the engine", async () => {
		const { client, db } = await makeClient({ hostRegex: "lab\\.test" });
		const payload = await runCode(
			client,
			`const r = await bc.send_request({
				 request_b64: Buffer.from("GET / HTTP/1.1\\r\\nHost: 127.0.0.1\\r\\n\\r\\n", "latin1").toString("base64"),
				 scheme: "http",
			 });
			 return { ok: r.ok, error: r.error.startsWith("out-of-scope") };`,
		);
		// the script itself succeeded — the send inside it was refused
		expect(payload.ok).toBe(true);
		expect(payload.result.ok).toBe(false);
		expect(payload.result.error).toBe(true);
		expect(listFlows(db)).toHaveLength(0);
		await client.close();
	});

	it("the send budget stops a loop and refusals cost nothing", async () => {
		const port = await origin();
		const { client, db } = await makeClient();
		const payload = await runCode(
			client,
			`const outcomes = [];
			 for (let i = 0; i < 5; i++) {
				 const r = await bc.send_request({
					 request_b64: Buffer.from("GET /?i=" + i + " HTTP/1.1\\r\\nHost: 127.0.0.1:${port}\\r\\n\\r\\n", "latin1").toString("base64"),
					 scheme: "http",
					 port: ${port},
				 });
				 outcomes.push(r.ok);
			 }
			 return { sent: outcomes.filter(Boolean).length, refused: outcomes.filter((x) => !x).length };`,
			{ max_sends: 2 },
		);
		expect(payload.ok).toBe(true);
		expect(payload.result).toEqual({ sent: 2, refused: 3 });
		expect(payload.stats.send_calls).toBe(2);
		expect(payload.stats.cut).toBe(true);
		expect(payload.stats.cut_reason).toContain("send budget exhausted");
		expect(listFlows(db)).toHaveLength(2);
		await client.close();
	});

	it("max_sends: 0 disables send_request entirely", async () => {
		const port = await origin();
		const { client } = await makeClient();
		const payload = await runCode(
			client,
			`const r = await bc.send_request({
				 request_b64: Buffer.from("GET / HTTP/1.1\\r\\nHost: 127.0.0.1:${port}\\r\\n\\r\\n", "latin1").toString("base64"),
				 scheme: "http",
				 port: ${port},
			 });
			 return r.ok;`,
			{ max_sends: 0 },
		);
		expect(payload.result).toBe(false);
		expect(payload.stats.send_calls).toBe(0);
		await client.close();
	});

	it("max_sends: 0 also disables crawl network traffic", async () => {
		const port = await origin();
		const { client, db } = await makeClient();
		const payload = await runCode(
			client,
			`const r = await bc.crawl_target({
				 target_url: "http://127.0.0.1:${port}/",
				 max_pages: 1,
			 });
			 return { ok: r.ok, cut: r.data.cut, attempted: r.data.attempted };`,
			{ max_sends: 0 },
		);
		expect(payload.result).toEqual({ ok: true, cut: true, attempted: 1 });
		expect(payload.stats.send_calls).toBe(0);
		expect(listFlows(db)).toHaveLength(0);
		expect(
			listAuditEntries(db).some((e) => e.action === "network-budget-exceeded"),
		).toBe(true);
		await client.close();
	});

	it("the tool-call budget caps loops that only read", async () => {
		const { client } = await makeClient({ codeMode: { maxToolCalls: 3 } });
		const payload = await runCode(
			client,
			`let ok = 0;
			 for (let i = 0; i < 10; i++) {
				 if ((await bc.check_scope({ host: "x.test" })).ok) ok++;
			 }
			 return ok;`,
		);
		expect(payload.result).toBe(3);
		expect(payload.stats.tool_calls).toBe(3);
		expect(payload.stats.cut).toBe(true);
		expect(payload.stats.cut_reason).toContain("tool-call budget");
		await client.close();
	});

	it("the aggregate tool-result byte budget refuses oversized and later replies", async () => {
		const { client } = await makeClient({ codeMode: { maxOutputBytes: 512 } });
		const payload = await runCode(
			client,
			`let ok = 0;
			 let refused = 0;
			 for (let i = 0; i < 10; i++) {
				 const r = await bc.check_scope({ host: "x.test" });
				 if (r.ok) ok++;
				 else refused++;
			 }
			 return { ok, refused };`,
		);
		expect(payload.result.ok).toBeGreaterThan(0);
		expect(payload.result.ok).toBeLessThan(10);
		expect(payload.result.refused).toBeGreaterThan(0);
		expect(payload.stats.tool_result_bytes).toBeGreaterThan(0);
		expect(payload.stats.tool_result_bytes).toBeLessThanOrEqual(512);
		expect(payload.stats.cut).toBe(true);
		expect(payload.stats.cut_reason).toContain("tool-result byte budget");
		await client.close();
	});

	it("a script that never finishes is killed at the wall clock", async () => {
		const { client } = await makeClient();
		const payload = await runCode(client, `await new Promise(() => {});`, {
			timeout_ms: 1000,
		});
		expect(payload.ok).toBe(false);
		expect(payload.error).toContain("timeout after 1000ms");
		expect(payload.stats.cut).toBe(true);
		await client.close();
	});

	it("timeout aborts in-flight sends and waits for terminal flow state", {
		timeout: 10000,
	}, async () => {
		const port = await origin(5000);
		const { client, db } = await makeClient();
		const payload = await runCode(
			client,
			`const r = await bc.send_request({
				 request_b64: Buffer.from("GET /slow HTTP/1.1\\r\\nHost: 127.0.0.1:${port}\\r\\n\\r\\n", "latin1").toString("base64"),
				 scheme: "http",
				 port: ${port},
				 timeout_ms: 10000,
			 });
			 return r;`,
			{ timeout_ms: 1000 },
		);
		expect(payload.ok).toBe(false);
		expect(payload.error).toContain("timeout after 1000ms");
		const flows = listFlows(db);
		expect(flows).toHaveLength(1);
		expect(flows[0]?.state).toBe("aborted");
		expect(flows[0]?.target).toBe("/slow");
		expect(
			listAuditEntries(db).some((e) => e.action === "network-request"),
		).toBe(true);
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(listFlows(db)).toHaveLength(1);
		await client.close();
	});

	it("a synchronous infinite loop is stopped by the vm timeout", async () => {
		const { client } = await makeClient();
		const payload = await runCode(client, `while (true) {}`, {
			timeout_ms: 1000,
		});
		expect(payload.ok).toBe(false);
		expect(payload.error).toContain("timed out");
		await client.close();
	});

	it("console output comes back through logs, capped", async () => {
		const { client } = await makeClient();
		const payload = await runCode(
			client,
			`console.log("step 1 done");
			 console.log("found", 2, "flows");
			 return "done";`,
		);
		expect(payload.logs).toEqual(["step 1 done", "found 2 flows"]);

		// a tiny cap drops the overflow, the run continues
		const capped = await makeClient({ codeMode: { maxLogBytes: 11 } });
		const payloadCapped = await runCode(
			capped.client,
			`console.log("step 1 done");
			 console.log("found 2 flows");
			 return true;`,
		);
		expect(payloadCapped.logs).toEqual(["step 1 done"]);
		expect(payloadCapped.stats.logs_cut).toBe(true);
		await client.close();
		await capped.client.close();
	});

	it("the sandbox has no host globals and no code generation", async () => {
		const { client } = await makeClient();
		const payload = await runCode(
			client,
			`let evalError = "";
			 try { eval("1 + 1"); } catch (e) { evalError = e.name; }
			 let importError = "";
			 try { await import("node:fs"); } catch (e) { importError = String(e).slice(0, 60); }
			 return {
				 process: typeof process,
				 require: typeof require,
				 fetch: typeof fetch,
				 evalError,
				 importError,
			 };`,
		);
		// host globals do not leak into the vm realm; code generation from
		// strings is disabled process-wide (--disallow-code-generation-from-strings)
		// and dynamic import out of the vm context is refused
		expect(payload.result).toMatchObject({
			process: "undefined",
			require: "undefined",
			fetch: "undefined",
			evalError: "EvalError",
		});
		expect(payload.result.importError).not.toBe("");
		await client.close();
	});

	it("a broken script fails with its message, not a crash", async () => {
		const { client } = await makeClient();
		const payload = await runCode(client, `throw new Error("boom");`);
		expect(payload.ok).toBe(false);
		expect(payload.error).toContain("boom");
		expect(payload.stats.cut).toBe(false);
		await client.close();
	});

	it("the result cap truncates an oversized return value", async () => {
		const { client } = await makeClient({ codeMode: { maxOutputBytes: 512 } });
		const payload = await runCode(
			client,
			`return { big: "x".repeat(100000) };`,
		);
		expect(payload.result.truncated).toBe(true);
		expect(payload.result.bytes).toBeGreaterThan(512);
		expect(payload.result.preview.length).toBeLessThanOrEqual(512);
		await client.close();
	});

	it("a second run_code while one is running is rejected", async () => {
		const { client } = await makeClient();
		// the first run stays busy across many IPC round trips
		const first = runCode(
			client,
			`let n = 0;
			 for (let i = 0; i < 40; i++) {
				 if ((await bc.check_scope({ host: "x.test" })).ok) n++;
			 }
			 return n;`,
		);
		const second = await client.callTool({
			name: "run_code",
			arguments: { code: `return 1;` },
		});
		expect(second.isError).toBe(true);
		const secondText =
			/** @type {{ content?: Array<{ text?: string }> }} */ (second)
				.content?.[0]?.text ?? "";
		expect(secondText).toContain("in progress");
		expect(await first).toMatchObject({ result: 40 });
		await client.close();
	});

	it("every run leaves an mcp-run-code audit entry with the code hash", async () => {
		const { client, db } = await makeClient();
		await runCode(client, `return 42;`);
		const entries = listAuditEntries(db).filter(
			(e) => e.action === "mcp-run-code",
		);
		expect(entries).toHaveLength(1);
		const params = JSON.parse(/** @type {string} */ (entries[0].params));
		expect(params.sha256).toMatch(/^[0-9a-f]{64}$/);
		expect(params.code_bytes).toBe(`return 42;`.length);
		expect(entries[0].actor).toBe("agent");
		await client.close();
	});

	it("facade results match the direct tool call", async () => {
		const { client } = await makeClient();
		const direct = await client.callTool({
			name: "list_scope_rules",
			arguments: {},
		});
		const directRows = JSON.parse(
			/** @type {{ content: Array<{ text?: string }> }} */ (direct).content[0]
				.text ?? "[]",
		);
		const payload = await runCode(
			client,
			`return (await bc.list_scope_rules({})).data;`,
		);
		expect(payload.result).toEqual(directRows);
		await client.close();
	});
});
