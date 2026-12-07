// Code-mode behavior verification against a real lab (default: Juice Shop).
//
// The unit tests in tests/code-mode.test.js prove the guards; this script
// proves the *behavior* end to end over the real stdio transport against a
// running lab: crawl a real SPA, chain list→scan→aggregate in one script,
// hit the send budget, get an out-of-scope send refused by the engine, and
// confirm the sandbox holds.
//
// Usage:
//   node docs/demos/code-mode-lab-verify.mjs [targetUrl]
//   pnpm lab:up   # Juice Shop on :3000, DVWA on :4280
//
// The script seeds its own throw-away project database with one scope rule
// (scope cannot be created over MCP by design) and spawns `bc mcp` against
// it, exactly like a real client would.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { addScopeRule, openDb } from "../../engine/store/repo.js";

const target = process.argv[2] ?? "http://127.0.0.1:3000/";
const origin = new URL(target);
const hostRegex = origin.hostname.replaceAll(".", "\\.");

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
 * @param {boolean} condition
 * @param {string} message
 */
function assert(condition, message) {
	if (!condition) throw new Error(message);
}

// --- a throw-away project database with the lab in scope --------------------
const dir = mkdtempSync(join(tmpdir(), "bc-code-lab-"));
const dbPath = join(dir, "proxy.sqlite");
const db = openDb(dbPath);
addScopeRule(db, { kind: "include", hostRegex });
db.close();

// --- the MCP server, in its own process --------------------------------------
const transport = new StdioClientTransport({
	command: process.execPath,
	args: [
		join(import.meta.dirname, "..", "..", "engine", "bin", "bc.js"),
		"mcp",
		"--db",
		dbPath,
	],
});
const client = new Client({ name: "code-mode-lab-verify", version: "0.0.0" });

/**
 * @param {string} code
 * @param {Record<string, unknown>} [args]
 * @returns {Promise<{ ok: boolean, result?: any, error?: string, logs: string[], stats: Record<string, any> }>}
 */
async function runCode(code, args = {}) {
	const res = await client.callTool({
		name: "run_code",
		arguments: { code, ...args },
	});
	const text =
		/** @type {{ content?: Array<{ text?: string }> }} */ (res).content?.[0]
			?.text ?? "";
	assert(!res.isError, text.slice(0, 200));
	return JSON.parse(text);
}

/**
 * @param {string} name
 * @param {() => Promise<string>} run
 */
async function checkTool(name, run) {
	try {
		check(name, true, await run());
	} catch (err) {
		check(name, false, err instanceof Error ? err.message : String(err));
	}
}

try {
	await client.connect(transport);

	await checkTool("check_scope answers for the lab", async () => {
		const res = await client.callTool({
			name: "check_scope",
			arguments: { url: target },
		});
		const verdict = JSON.parse(
			/** @type {{ content?: Array<{ text?: string }> }} */ (res).content?.[0]
				?.text ?? "{}",
		);
		assert(verdict.in_scope === true, `in_scope ${verdict.in_scope}`);
		return `${origin.host} in scope`;
	});

	await checkTool("crawl the lab through the facade", async () => {
		const out = await runCode(
			`const c = await bc.crawl_target({
				 target_url: ${JSON.stringify(target)},
				 max_depth: 1,
				 max_pages: 10,
			 });
			 return { ok: c.ok, crawled: c.data.crawled, errors: (c.data.errors ?? []).length };`,
			{ timeout_ms: 30000 },
		);
		assert(out.ok === true, out.error ?? "run failed");
		assert(out.result.crawled >= 1, `crawled ${out.result.crawled}`);
		return `${out.result.crawled} page(s) in one call`;
	});

	await checkTool(
		"one script: list → passive scan → aggregate by check",
		async () => {
			const out = await runCode(
				`const flows = await bc.list_flows({ limit: 50 });
				 const mine = flows.data.filter((f) => f.host === ${JSON.stringify(origin.hostname)});
				 if (mine.length === 0) return { flows: 0 };
				 const scan = await bc.run_passive_scan({ ids: mine.map((f) => f.id) });
				 const byCheck = {};
				 for (const r of scan.data.results) {
					 for (const f of r.findings) byCheck[f.check_id] = (byCheck[f.check_id] ?? 0) + 1;
				 }
				 return { flows: mine.length, scanned: scan.data.scanned, byCheck };`,
				{ timeout_ms: 30000 },
			);
			assert(out.ok === true, out.error ?? "run failed");
			assert(out.result.scanned >= 1, `scanned ${out.result.scanned}`);
			const checks = Object.keys(out.result.byCheck);
			assert(checks.length >= 1, "no findings aggregated");
			return `${out.result.scanned} flows scanned, ${checks.length} check type(s) — 2 tool calls total`;
		},
	);

	await checkTool("search inside a script without round trips", async () => {
		const out = await runCode(
			`const hits = await bc.search_flows({ q: "script" });
			 return { ok: hits.ok, hits: hits.data.length };`,
		);
		assert(out.ok === true, out.error ?? "run failed");
		assert(out.result.hits >= 1, `hits ${out.result.hits}`);
		return `${out.result.hits} FTS hit(s) filtered in-script`;
	});

	await checkTool("send budget stops a loop mid-way", async () => {
		const out = await runCode(
			`const outcomes = [];
			 for (let i = 0; i < 3; i++) {
				 const r = await bc.send_request({
					 request_b64: Buffer.from("GET /?budget=" + i + " HTTP/1.1\\r\\nHost: ${origin.host}\\r\\n\\r\\n", "latin1").toString("base64"),
					 port: ${origin.port},
				 });
				 outcomes.push(r.ok === true);
			 }
			 return { sent: outcomes.filter(Boolean).length, refused: outcomes.filter((x) => !x).length };`,
			{ max_sends: 1 },
		);
		assert(out.ok === true, out.error ?? "run failed");
		assert(out.result.sent === 1, `sent ${out.result.sent}`);
		assert(out.result.refused === 2, `refused ${out.result.refused}`);
		assert(out.stats.cut === true, "no cut marker");
		assert(
			String(out.stats.cut_reason).includes("send budget exhausted"),
			String(out.stats.cut_reason),
		);
		return `1 sent, 2 refused — refusals cost nothing`;
	});

	await checkTool("out-of-scope send inside a script is refused", async () => {
		const out = await runCode(
			`const r = await bc.send_request({
				 request_b64: Buffer.from("GET / HTTP/1.1\\r\\nHost: evil.test\\r\\n\\r\\n", "latin1").toString("base64"),
			 });
			 const flows = await bc.list_flows({ host: "evil.test" });
			 return { ok: r.ok, refused: String(r.error).startsWith("out-of-scope"), flows: flows.data.length };`,
		);
		assert(out.ok === true, out.error ?? "run failed");
		assert(out.result.ok === false, "the send went through");
		assert(out.result.refused === true, String(out.result.error));
		assert(out.result.flows === 0, `recorded ${out.result.flows} flow(s)`);
		return `engine refused it, nothing recorded`;
	});

	await checkTool("the sandbox holds against a real script", async () => {
		const out = await runCode(
			`let evalError = "";
			 try { eval("1 + 1"); } catch (e) { evalError = e.name; }
			 return {
				 process: typeof process,
				 require: typeof require,
				 fetch: typeof fetch,
				 evalError,
			 };`,
		);
		assert(out.result.process === "undefined", "process leaked");
		assert(out.result.require === "undefined", "require leaked");
		assert(out.result.fetch === "undefined", "fetch leaked");
		assert(out.result.evalError === "EvalError", "eval was not blocked");
		return `no host globals, code generation disabled`;
	});

	await checkTool("console output and audit trail", async () => {
		const out = await runCode(
			`console.log("lab verify marker");
			 return "done";`,
		);
		assert(out.logs.includes("lab verify marker"), "log lost");
		const audit = await client.callTool({
			name: "list_audit_entries",
			arguments: { action: "mcp-run-code" },
		});
		const rows = JSON.parse(
			/** @type {{ content?: Array<{ text?: string }> }} */ (audit).content?.[0]
				?.text ?? "[]",
		);
		assert(rows.length >= 7, `${rows.length} audit entries`);
		assert(
			rows.every(
				(/** @type {{ params: string }} */ r) =>
					JSON.parse(r.params).sha256?.length === 64,
			),
			"a run has no code hash",
		);
		return `${rows.length} mcp-run-code entries, every one hashed`;
	});
} finally {
	await client.close().catch(() => undefined);
	rmSync(dir, { recursive: true, force: true });
}

console.log("code mode — lab behavior verification\n");
console.log(`  target: ${target}\n`);
for (const [name, ok, detail] of results) {
	console.log(`  ${ok ? "PASS" : "FAIL"}  ${name.padEnd(46)} ${detail}`);
}
const failed = results.filter(([, ok]) => !ok).length;
console.log(
	`\n  result: ${pass ? "PASS" : "FAIL"} — ${results.length - failed}/${results.length} checks passed\n`,
);
process.exit(pass ? 0 : 1);
