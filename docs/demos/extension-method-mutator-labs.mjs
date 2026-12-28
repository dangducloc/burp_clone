// method-mutator vs the LOCAL LABS (pnpm lab:up):
//   test-web   127.0.0.1:3000  POST /api/auth/login -> 401 (drops body framing)
//   juice-shop 127.0.0.1:3001  GET  /api/Products   -> 200
//   dvwa       127.0.0.1:4280  GET  /login.php      -> 200
// Per lab: record one flow through the real proxy, then invoke the read-class
// extension over the 9-method matrix. GET/HEAD/OPTIONS are sent (the real
// status must match); POST/PUT/PATCH/DELETE/TRACE/CONNECT refuse pre-dispatch.
// Usage: node docs/demos/extension-method-mutator-labs.mjs
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../../engine/api/mcp_server.js";
import {
	enableExtension,
	installExtensionFromBundle,
	writeExtensionBundle,
} from "../../engine/extension/index.js";
import { HookRegistry } from "../../engine/pipeline/hooks.js";
import { InterceptQueue } from "../../engine/pipeline/intercept.js";
import { startProxyListener } from "../../engine/proxy/listener.js";
import { loadOrCreateCa } from "../../engine/proxy/tls/ca.js";
import { BlobStore } from "../../engine/store/blobs.js";
import { listAuditEntries, openDb } from "../../engine/store/repo.js";

const REFUSED_METHODS = ["POST", "PUT", "PATCH", "DELETE", "TRACE", "CONNECT"];

/** @type {Array<{name: string, port: number, method: string, path: string, body?: string, contentType?: string, baseStatus: number, allowed: Array<[string, number]>, expectDropped: string[]}>} */
const LABS = [
	{
		name: "test-web",
		port: 3000,
		method: "POST",
		path: "/api/auth/login",
		body: '{"username":"nobody","password":"wrong"}',
		contentType: "application/json",
		baseStatus: 401,
		allowed: [
			["GET", 404],
			["HEAD", 404],
			["OPTIONS", 200],
		],
		expectDropped: ["content-length", "content-type"],
	},
	{
		name: "juice-shop",
		port: 3001,
		method: "GET",
		path: "/api/Products",
		baseStatus: 200,
		allowed: [
			["GET", 200],
			["HEAD", 200],
			["OPTIONS", 204],
		],
		expectDropped: [],
	},
	{
		name: "dvwa",
		port: 4280,
		method: "GET",
		path: "/login.php",
		baseStatus: 200,
		allowed: [
			["GET", 200],
			["HEAD", 200],
			["OPTIONS", 200],
		],
		expectDropped: [],
	},
];

/** Reachability probe against a lab root. @param {number} port */
function reachable(port) {
	return new Promise((resolve) => {
		const req = http.request(
			{ host: "127.0.0.1", port, method: "GET", path: "/" },
			(res) => {
				res.resume();
				res.on("end", () => resolve(res.statusCode ?? 0));
			},
		);
		req.on("error", () => resolve(0));
		req.setTimeout(3000, () => req.destroy(new Error("timeout")));
		req.end();
	});
}

// --- preflight: all three labs must be up ------------------------------------
for (const lab of LABS) {
	const status = await reachable(lab.port);
	if (status === 0) {
		console.log(
			`lab ${lab.name} unreachable at 127.0.0.1:${lab.port} - start it with: pnpm lab:up`,
		);
		process.exit(2);
	}
}

/** @type {string[]} */
const tempDirs = [];

// --- engine + real proxy listener, so the base flows come from History -------
const dir = mkdtempSync(join(tmpdir(), "bc-mutator-labs-"));
tempDirs.push(dir);
const db = openDb(join(dir, "proxy.sqlite"));
db.prepare(
	`INSERT INTO scope_rule (kind, host_regex, path_regex, enabled, note)
	 VALUES ('include', '127[.]0[.]0[.]1', NULL, 1, 'mutator labs demo')`,
).run();
const ca = (await loadOrCreateCa(join(dir, "ca"))).ca;
const proxy = await startProxyListener({
	port: 0,
	db,
	ca,
	blobStore: new BlobStore(join(dir, "blobs")),
	intercept: new InterceptQueue(),
	hooks: new HookRegistry({ db }),
});

/**
 * Records one request through the real proxy to 127.0.0.1:<port>.
 * @param {number} port
 * @param {string} method
 * @param {string} path
 * @param {string} [body]
 * @param {string} [contentType]
 */
function viaProxy(port, method, path, body, contentType) {
	return new Promise((resolve) => {
		const payload = body === undefined ? null : Buffer.from(body, "utf8");
		const req = http.request({
			host: "127.0.0.1",
			port: proxy.port,
			path: `http://127.0.0.1:${port}${path}`,
			method,
			headers: {
				host: `127.0.0.1:${port}`,
				...(payload === null
					? {}
					: {
							"content-type": contentType ?? "application/octet-stream",
							"content-length": String(payload.length),
						}),
			},
		});
		req.on("response", (res) => {
			res.resume();
			res.on("end", () => resolve(res.statusCode ?? 0));
		});
		req.on("error", () => resolve(-1));
		if (payload !== null) req.write(payload);
		req.end();
	});
}

// --- build, install, enable the signed mutator bundle ------------------------
const { privateKey } = generateKeyPairSync("ed25519");
const entryCode = [
	"// bcArgs: { flow_id: number, method: string }",
	"const flow = await bc.get_flow({ id: bcArgs.flow_id });",
	"if (!flow.ok) return { step: 'get_flow', ok: false, error: flow.error };",
	"const f = flow.data;",
	"const head = Buffer.from(f.req_head_b64, 'base64').toString('latin1');",
	"const cut = head.indexOf('\\r\\n\\r\\n');",
	"const headPart = cut === -1 ? head : head.slice(0, cut);",
	"const lines = headPart.split('\\r\\n');",
	"const requestLine = lines[0] ?? '';",
	"const target = requestLine.split(' ')[1] ?? '/';",
	"// a head-only replay must not carry body framing: drop it",
	"const dropped = [];",
	"const kept = [];",
	"for (let i = 1; i < lines.length; i++) {",
	"  const line = lines[i];",
	"  const name = line.slice(0, line.indexOf(':')).toLowerCase();",
	"  if (name === 'content-length' || name === 'transfer-encoding' || name === 'content-type') {",
	"    dropped.push(name);",
	"    continue;",
	"  }",
	"  kept.push(line);",
	"}",
	"const newHead = bcArgs.method + ' ' + target + ' HTTP/1.1\\r\\n' + kept.join('\\r\\n') + '\\r\\n\\r\\n';",
	"const sent = await bc.send_request({",
	"  request_b64: Buffer.from(newHead, 'latin1').toString('base64'),",
	"  scheme: f.scheme,",
	"  port: f.port,",
	"});",
	"return {",
	"  flow_id: bcArgs.flow_id,",
	"  original: { method: f.method, target: f.target, status: f.status },",
	"  mutated: { method: bcArgs.method, target, status: sent.ok ? (sent.data?.status ?? null) : null },",
	"  dropped_headers: dropped,",
	"  ...(sent.ok ? {} : { refusal: sent.error }),",
	"};",
	"",
].join("\n");
const bundle = join(dir, "bundle");
writeExtensionBundle(bundle, {
	manifest: {
		schema: "extension-manifest@1",
		id: "method-mutator",
		name: "Method mutator (local labs)",
		version: "1.0.0",
		entry: "main.js",
		capabilities: {
			tools: ["get_flow", "send_request", "list_flows"],
			network_class: "read",
		},
		budgets: {
			wall_clock_ms: 15000,
			max_tool_calls: 20,
			max_sends: 5,
			max_output_bytes: 32768,
		},
	},
	files: { "main.js": entryCode },
	signingKeyPem: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
});
const installed = installExtensionFromBundle(db, {
	bundleDir: bundle,
	extensionsDir: join(dir, "extensions"),
	installedBy: "operator",
});
enableExtension(db, installed.id);

// --- the agent side: real MCP server over an in-memory transport ------------
const mcp = createMcpServer({ db, blobStore: null });
const client = new Client({ name: "mutator-labs-demo", version: "0.0.0" });
const [clientT, serverT] = InMemoryTransport.createLinkedPair();
await mcp.connect(serverT);
await client.connect(clientT);

/** @type {Array<[string, boolean, string]>} */
const results = [];
let pass = true;
/** @param {string} name @param {boolean} ok @param {string} detail */
function check(name, ok, detail) {
	if (!ok) pass = false;
	results.push([name, ok, detail]);
}
/** @param {string} name @param {Record<string, unknown>} args */
async function call(name, args) {
	const res = await client.callTool({ name, arguments: args });
	const text = res.content?.[0]?.text ?? "";
	let json = null;
	try {
		json = JSON.parse(text);
	} catch {
		json = null;
	}
	return { text, json, isError: res.isError === true };
}

try {
	let totalInvocations = 0;
	for (const lab of LABS) {
		const recorded = await viaProxy(
			lab.port,
			lab.method,
			lab.path,
			lab.body,
			lab.contentType,
		);
		await new Promise((r) => setTimeout(r, 250)); // batch writer flush
		check(
			`${lab.name}: base flow recorded via proxy (${lab.method} ${lab.path} -> ${lab.baseStatus})`,
			recorded === lab.baseStatus,
			`proxy saw ${recorded}`,
		);

		const listed = await call("list_flows", { limit: 100 });
		const rows = Array.isArray(listed.json) ? listed.json : [];
		const base = rows.find(
			(f) =>
				f.source === "proxy" &&
				f.port === lab.port &&
				f.method === lab.method &&
				f.target === lab.path,
		);
		check(
			`${lab.name}: base flow found in History`,
			base !== undefined,
			base
				? `flow #${base.id} ${base.method} ${base.target} -> ${base.status}`
				: "not found",
		);
		if (base === undefined) continue;

		/** @type {string[]} */
		const line = [];
		let labOk = true;
		/** @type {unknown} */
		let dropped;
		for (const [method, wantStatus] of lab.allowed) {
			const out = await call("invoke_extension", {
				extension_id: "method-mutator",
				arguments: { flow_id: base.id, method },
			});
			const r = /** @type {any} */ (out.json)?.result;
			totalInvocations++;
			if (method === lab.allowed[0][0]) dropped = r?.dropped_headers;
			const good =
				r?.original?.status === lab.baseStatus &&
				r?.mutated?.status === wantStatus &&
				r?.refusal === undefined;
			if (!good) labOk = false;
			line.push(
				`${method}:${good ? `sent->${wantStatus}` : `BAD ${JSON.stringify(r)}`}`,
			);
		}
		for (const method of REFUSED_METHODS) {
			const out = await call("invoke_extension", {
				extension_id: "method-mutator",
				arguments: { flow_id: base.id, method },
			});
			const r = /** @type {any} */ (out.json)?.result;
			totalInvocations++;
			const refused =
				String(r?.refusal ?? "").includes("extension-read-class") &&
				r?.mutated?.status === null;
			if (!refused) labOk = false;
			line.push(
				`${method}:${refused ? "refused" : `BAD ${JSON.stringify(r)}`}`,
			);
		}
		check(
			`${lab.name}: 9-method matrix (3 sent, 6 refused pre-dispatch)`,
			labOk,
			line.join(" | "),
		);
		check(
			`${lab.name}: head-only replay drops body framing (${JSON.stringify(lab.expectDropped)})`,
			Array.isArray(dropped) &&
				lab.expectDropped.every((h) => dropped.includes(h)) &&
				(lab.expectDropped.length > 0 || dropped.length === 0),
			`dropped: ${JSON.stringify(dropped)}`,
		);

		const flows =
			/** @type {Array<{method: string, status: number | null}>} */ (
				db
					.prepare("SELECT method, status FROM flow WHERE port = ? ORDER BY id")
					.all(lab.port)
			);
		const expectedMethods = [lab.method, ...lab.allowed.map(([m]) => m)]
			.sort()
			.join(",");
		const actualMethods = flows
			.map((f) => f.method)
			.sort()
			.join(",");
		check(
			`${lab.name}: History has 4 flows only (1 proxy + 3 allowed, 0 refused)`,
			flows.length === 4 && actualMethods === expectedMethods,
			`flows: ${flows.map((f) => `${f.method}:${f.status}`).join(", ")}`,
		);
	}

	const runs = /** @type {Array<{ok: number, send_calls: number}>} */ (
		db.prepare("SELECT ok, send_calls FROM extension_run").all()
	);
	check(
		"27 invocations, exactly 9 sends charged, every run ok",
		totalInvocations === 27 &&
			runs.length === 27 &&
			runs.filter((r) => r.send_calls === 1).length === 9 &&
			runs.every((r) => r.ok === 1),
		`runs=${runs.length} sends=${runs.reduce((a, r) => a + r.send_calls, 0)}`,
	);
	const audits = listAuditEntries(db, 200).filter(
		(e) => e.action === "mcp-invoke-extension",
	);
	check(
		"every invocation audited",
		audits.length === 27,
		`${audits.length} mcp-invoke-extension entries`,
	);
} catch (err) {
	check(
		"unexpected failure",
		false,
		err instanceof Error ? err.message : String(err),
	);
} finally {
	await client.close().catch(() => undefined);
	await proxy.close();
	db.close();
	for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
}

console.log("method-mutator extension against local labs:");
for (const [name, ok, detail] of results) {
	console.log(`  ${ok ? "PASS" : "FAIL"}  ${name} - ${detail}`);
}
console.log(pass ? "\nALL CHECKS PASS" : "\nFAILURES PRESENT");
setTimeout(() => process.exit(pass ? 0 : 1), 100);
