// MCP tool verification — every registered tool, over the real stdio transport.
//
// This is the live counterpart to `tests/mcp-all-tools.test.js`: the test
// suite drives the server in-process over an in-memory transport, while this
// script launches a real `bc mcp` child process and talks to it over stdio,
// exactly like an MCP client does.
//
// Since Stage 0.6 the sweep runs the PRODUCTION topology: an engine API app
// is hosted in this process (the `bc serve` role) and `bc mcp` discovers it
// through the runtime record and bridges to it — so the child exercises the
// stdio↔HTTP bridge, the engine-hosted MCP endpoint, and every tool, in one
// run. A throw-away local origin and a temporary database back the traffic;
// the script prints a PASS/FAIL table.
//
// Usage: node docs/demos/mcp-tools-verify.mjs

import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { generateApiAuth } from "../../engine/api/auth.js";
import { createApiApp } from "../../engine/api/rest.js";
import {
	apiRuntimePath,
	writeApiRuntimeState,
} from "../../engine/api/runtime.js";
import { addScopeRule, openDb } from "../../engine/store/repo.js";
import { EXPECTED_TOOLS } from "../../tests/mcp-expected-tools.js";

/** @type {Array<[string, boolean, string]>} */
const results = [];
let pass = true;

/**
 * @param {string} name
 * @param {boolean} ok
 * @param {string} detail
 */
function check(name, ok, detail) {
	if (!ok) pass = false;
	results.push([name, ok, detail]);
}

/**
 * Runs one tool call and records the outcome. A thrown error is a failure.
 * @param {string} tool
 * @param {() => Promise<string>} run
 */
async function checkTool(tool, run) {
	try {
		check(tool, true, await run());
	} catch (err) {
		check(tool, false, err instanceof Error ? err.message : String(err));
	}
}

/**
 * @param {boolean} condition
 * @param {string} message
 */
function assert(condition, message) {
	if (!condition) throw new Error(message);
}

// --- a local origin: pages to crawl, a form to mutate, a body to search ----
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
					"<form method='POST' action='/login'><input name='uid' value=''></form>" +
					"</body></html>",
			),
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
const port = /** @type {import("node:net").AddressInfo} */ (server.address())
	.port;

// --- a temporary project database ------------------------------------------
const dir = mkdtempSync(join(tmpdir(), "bc-mcp-verify-"));
const dbPath = join(dir, "proxy.sqlite");
const db = openDb(dbPath);
addScopeRule(db, { kind: "include", hostRegex: "127\\.0\\.0\\.1" });

/**
 * @param {string} text
 * @returns {string} base64 wire bytes
 */
const raw = (text) => Buffer.from(text, "latin1").toString("base64");

// --- the engine: the `bc serve` role, hosted in this process ----------------
// `bc mcp` discovers it through the runtime record (PID liveness + db match)
// and bridges to its /v1/mcp endpoint — the production topology.
const auth = generateApiAuth();
const engine = createApiApp({ db, auth, blobStore: null });
await engine.listen({ port: 0, host: "127.0.0.1" });
const engineAddress = /** @type {{ port: number }} */ (engine.server.address());
const runtimeFile = apiRuntimePath(engineAddress.port);
writeApiRuntimeState(engineAddress.port, auth, dbPath);

// --- the MCP server, in its own process ------------------------------------
const transport = new StdioClientTransport({
	command: process.execPath,
	args: [
		join(import.meta.dirname, "..", "..", "engine", "bin", "bc.js"),
		"mcp",
		"--db",
		dbPath,
	],
});
const client = new Client({ name: "mcp-tools-verify", version: "0.0.0" });

/**
 * @param {string} name
 * @param {Record<string, unknown>} [args]
 * @returns {Promise<{ text: string, isError: boolean }>}
 */
async function call(name, args = {}) {
	const res = await client.callTool({ name, arguments: args });
	const first = res.content[0];
	return { text: first?.text ?? "", isError: res.isError === true };
}

/**
 * Calls a tool and parses its JSON answer.
 * @param {string} name
 * @param {Record<string, unknown>} [args]
 */
async function callJson(name, args = {}) {
	const out = await call(name, args);
	assert(out.isError === false, out.text);
	return JSON.parse(out.text);
}

try {
	await client.connect(transport);

	const { tools } = await client.listTools();
	const toolNames = tools.map((t) => t.name).sort();
	check(
		"the server registers the full tool set",
		JSON.stringify(toolNames) === JSON.stringify([...EXPECTED_TOOLS].sort()),
		`${toolNames.length} tools registered`,
	);

	// --- traffic: the flow every read tool works from ------------------------
	// (origin-form bytes carry no scheme — Stage 0.2 makes it explicit)
	const sent = await callJson("send_request", {
		request_b64: raw(`GET /data HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`),
		scheme: "http",
		port,
	});
	const flowId = /** @type {number} */ (sent.flow_id);
	const second = await callJson("send_request", {
		request_b64: raw(`GET /page2 HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`),
		scheme: "http",
		port,
	});
	const flowId2 = /** @type {number} */ (second.flow_id);
	const home = await callJson("send_request", {
		request_b64: raw(`GET / HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`),
		scheme: "http",
		port,
	});
	const flowIdHome = /** @type {number} */ (home.flow_id);
	const query = await callJson("send_request", {
		request_b64: raw(
			`GET /search?q=hello HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`,
		),
		scheme: "http",
		port,
	});
	const flowIdQuery = /** @type {number} */ (query.flow_id);

	await checkTool("send_request", async () => {
		assert(sent.status === 200, `status ${sent.status}`);
		return `status 200, flow #${flowId}`;
	});

	// --- read stored data ---------------------------------------------------
	await checkTool("list_flows", async () => {
		const rows = await callJson("list_flows", { source: "agent" });
		assert(rows.length >= 4, `${rows.length} rows`);
		return `${rows.length} flows`;
	});
	await checkTool("search_flows", async () => {
		const rows = await callJson("search_flows", { q: "needle" });
		assert(rows.length >= 1, `${rows.length} hits`);
		return `${rows.length} hit(s)`;
	});
	await checkTool("get_flow", async () => {
		const row = await callJson("get_flow", { id: flowId });
		assert(typeof row.req_head_b64 === "string", "no head");
		return `head ${row.req_head_b64.length} b64 chars`;
	});
	await checkTool("get_flow_body", async () => {
		const out = await call("get_flow_body", { id: flowId, side: "res" });
		const parsed = JSON.parse(out.text);
		assert(parsed.data.includes("needle"), out.text.slice(0, 80));
		return `${parsed.returned_bytes}/${parsed.total_bytes} body bytes`;
	});
	await checkTool("get_sitemap", async () => {
		const rows = await callJson("get_sitemap");
		assert(rows.length >= 1, `${rows.length} rows`);
		return `${rows.length} grouped row(s)`;
	});
	await checkTool("get_endpoint_context", async () => {
		const parsed = await callJson("get_endpoint_context", {
			flow_id: flowIdHome,
		});
		assert(parsed.forms.length >= 1, `${parsed.forms.length} forms`);
		return `${parsed.forms.length} form(s), ${parsed.request.points.length} point(s)`;
	});
	await checkTool("compare", async () => {
		const parsed = await callJson("compare", {
			a_flow_id: flowId,
			a_side: "req",
			b_flow_id: flowId2,
			b_side: "req",
		});
		assert(parsed.summary.equal === false, "expected a difference");
		return `${parsed.summary.changed} changed line(s)`;
	});
	await checkTool("export_request", async () => {
		const curl = await call("export_request", {
			flow_id: flowId,
			format: "curl",
		});
		const py = await call("export_request", {
			flow_id: flowId,
			format: "python",
		});
		assert(curl.text.includes("curl"), curl.text.slice(0, 80));
		assert(py.text.includes("requests"), py.text.slice(0, 80));
		return "curl + python";
	});
	await checkTool("decode", async () => {
		const out = await call("decode", {
			op: "base64",
			direction: "decode",
			input: Buffer.from("hello", "utf8").toString("base64"),
		});
		assert(out.text.includes("hello"), out.text);
		return "base64 round trip";
	});
	await checkTool("list_scope_rules", async () => {
		const rows = await callJson("list_scope_rules");
		assert(rows.length >= 1, `${rows.length} rules`);
		return `${rows.length} rule(s)`;
	});
	await checkTool("run_passive_scan", async () => {
		const parsed = await callJson("run_passive_scan", { ids: [flowId] });
		assert(parsed.scanned === 1, `scanned ${parsed.scanned}`);
		return `${parsed.results[0].findings.length} finding(s)`;
	});
	await checkTool("list_passive_findings", async () => {
		const rows = await callJson("list_passive_findings");
		assert(rows.length >= 1, `${rows.length} findings`);
		return `${rows.length} finding(s)`;
	});

	// --- inspect traffic or write findings ----------------------------------
	await checkTool("crawl_target", async () => {
		const parsed = await callJson("crawl_target", {
			target_url: `http://127.0.0.1:${port}/`,
			max_depth: 2,
			max_pages: 10,
		});
		assert(parsed.crawled >= 2, `crawled ${parsed.crawled}`);
		return `${parsed.crawled} page(s)`;
	});
	await checkTool("save_poc_to_repeater", async () => {
		const parsed = await callJson("save_poc_to_repeater", {
			name: "verify POC",
			request_b64: raw(
				`GET /poc?id=1' HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`,
			),
			notes: "from the tool verification",
		});
		assert(parsed.sent === false, "it sent something");
		return `poc #${parsed.poc_id}`;
	});
	await checkTool("mutate_flow", async () => {
		const parsed = await callJson("mutate_flow", {
			flow_id: flowIdQuery,
			mutation: { op: "set_point", point_id: "query.q", value: "1' OR 1=1--" },
		});
		assert(parsed.sent === false, "it sent something");
		assert(
			Buffer.from(parsed.request_b64, "base64")
				.toString("latin1")
				.includes("q=1%27+OR+1%3D1--"),
			"bad encoding",
		);
		return parsed.target;
	});

	// --- code mode -----------------------------------------------------------
	await checkTool("get_code_api", async () => {
		const out = await call("get_code_api");
		const parsed = JSON.parse(out.text);
		assert(
			parsed.api.includes("bc.send_request(args)"),
			"facade doc incomplete",
		);
		return `${parsed.api.length} chars`;
	});
	await checkTool("run_code", async () => {
		const out = await call("run_code", {
			code: `const flows = await bc.list_flows({ limit: 10 });
				const scan = await bc.run_passive_scan({ ids: flows.data.map(f => f.id).slice(0, 10) });
				console.log("scanned", scan.data.scanned, "flows");
				return { scanned: scan.data.scanned,
					with_findings: scan.data.results.filter(r => r.findings.length > 0).length };`,
		});
		assert(!out.isError, out.text.slice(0, 120));
		const parsed = JSON.parse(out.text);
		assert(parsed.ok === true, out.text.slice(0, 120));
		assert(parsed.result.scanned >= 1, `scanned ${parsed.result.scanned}`);
		assert(parsed.stats.tool_calls === 2, `${parsed.stats.tool_calls} calls`);
		assert(parsed.stats.send_calls === 0, "unexpected sends");
		assert(parsed.logs.length === 1, `${parsed.logs.length} log line(s)`);
		return `scanned ${parsed.result.scanned}, ${parsed.result.with_findings} with findings`;
	});

	// --- inspect the engagement state ---------------------------------------
	await checkTool("check_scope", async () => {
		const inside = await callJson("check_scope", {
			url: `http://127.0.0.1:${port}/x`,
		});
		const outside = await callJson("check_scope", { host: "evil.test" });
		assert(inside.in_scope === true, "in scope failed");
		assert(outside.in_scope === false, "out of scope failed");
		return "in-scope + out-of-scope";
	});
	await checkTool("list_audit_entries", async () => {
		const rows = await callJson("list_audit_entries");
		assert(
			rows.some(
				(/** @type {{ action: string }} */ row) => row.action === "mcp-send",
			),
			"no mcp-send entry",
		);
		return `${rows.length} entry/entries`;
	});
	await checkTool("list_oast_payloads", async () => {
		const rows = await callJson("list_oast_payloads");
		return `${rows.length} payload(s)`;
	});
	await checkTool("list_oast_interactions", async () => {
		const rows = await callJson("list_oast_interactions");
		return `${rows.length} interaction(s)`;
	});
	await checkTool("list_dom_sinks", async () => {
		const rows = await callJson("list_dom_sinks");
		return `${rows.length} sink(s)`;
	});
	await checkTool("list_browser_events", async () => {
		const rows = await callJson("list_browser_events");
		return `${rows.length} event(s)`;
	});
	await checkTool("list_macros", async () => {
		const rows = await callJson("list_macros");
		return `${rows.length} macro(s)`;
	});
	await checkTool("list_intruder_jobs", async () => {
		const rows = await callJson("list_intruder_jobs");
		return `${rows.length} job(s)`;
	});
	await checkTool("get_intruder_results", async () => {
		const rows = await callJson("get_intruder_results", { job_id: 1 });
		return `${rows.length} result(s)`;
	});
} finally {
	await client.close().catch(() => undefined);
	server.close();
	await engine.close();
	rmSync(runtimeFile, { force: true });
	db.close();
	rmSync(dir, { recursive: true, force: true });
}

console.log("mcp tool verification\n");
for (const [name, ok, detail] of results) {
	console.log(`  ${ok ? "PASS" : "FAIL"}  ${name.padEnd(24)} ${detail}`);
}
const failed = results.filter(([, ok]) => !ok).length;
console.log(
	`\n  result: ${pass ? "PASS" : "FAIL"} — ${results.length - failed}/${results.length} checks passed\n`,
);

process.exit(pass ? 0 : 1);
