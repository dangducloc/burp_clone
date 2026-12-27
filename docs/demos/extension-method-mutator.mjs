// The method-mutator extension (Phase 4.1 sample) — live demonstration.
//
// Story: an operator browsed the target through the proxy; the flows sit in
// History. The agent asks the extension to re-send a recorded request with a
// DIFFERENT method — the classic "does this endpoint enforce its method?"
// probe (a 405-on-POST route that answers GET is a finding, not noise).
//
// What the extension does per invocation (bcArgs: { flow_id, method }):
//   1. bc.get_flow        — reads the recorded request head (egress-redacted)
//   2. rewrites the request line to the wanted method and DROPS the body
//      framing headers (Content-Length / Transfer-Encoding / Content-Type) —
//      a head-only replay must not carry a framing lie
//   3. bc.send_request    — re-sends through the shared sender (scope, freeze,
//      audit, flow recording all apply)
//
// The manifest is read-class, so GET/HEAD/OPTIONS mutations run and a POST
// mutation is refused by the facade — the demo shows that refusal too.
//
// Usage: node docs/demos/extension-method-mutator.mjs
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
import { openDb } from "../../engine/store/repo.js";

/** @type {string[]} */
const tempDirs = [];
afterAllCleanup();

function afterAllCleanup() {
	process.on("exit", () => {
		for (const dir of tempDirs) {
			try {
				rmSync(dir, { recursive: true, force: true });
			} catch {
				// best effort on process exit
			}
		}
	});
}

// --- the target: method-aware, so the mutation has a story -------------------
/** Requests that actually reached the origin (the guard proof counter). */
let originHits = 0;
const server = http.createServer((req, res) => {
	originHits++;
	if (req.url === "/api/items") {
		if (req.method === "OPTIONS") {
			res.writeHead(204, {
				allow: "GET, HEAD, OPTIONS",
				"content-length": "0",
			});
			res.end();
			return;
		}
		if (req.method === "POST") {
			res.writeHead(405, { "content-type": "text/plain" });
			res.end("method not allowed - POST-only write endpoint");
			return;
		}
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ items: [{ id: 1, name: "widget" }] }));
		return;
	}
	res.writeHead(200, { "content-type": "text/html" });
	res.end("<html><body>ok</body></html>");
});
await new Promise((r) => server.listen(0, "127.0.0.1", () => r(undefined)));
const originPort = /** @type {import("node:net").AddressInfo} */ (
	server.address()
).port;

// --- engine + a real proxy listener, so the flows come from History ---------
const dir = mkdtempSync(join(tmpdir(), "bc-mutator-"));
tempDirs.push(dir);
const db = openDb(join(dir, "proxy.sqlite"));
db.prepare(
	`INSERT INTO scope_rule (kind, host_regex, path_regex, enabled, note)
	 VALUES ('include', '127[.]0[.]0[.]1', NULL, 1, 'mutator demo')`,
).run();
const blobStore = new BlobStore(join(dir, "blobs"));
const ca = (await loadOrCreateCa(join(dir, "ca"))).ca;
const proxy = await startProxyListener({
	port: 0,
	db,
	ca,
	blobStore,
	intercept: new InterceptQueue(),
	hooks: new HookRegistry({ db }),
});

/** Records one request through the real proxy. @param {string} method @param {string} path @param {string} [body] */
function viaProxy(method, path, body) {
	return new Promise((resolve) => {
		const payload = body === undefined ? null : Buffer.from(body, "utf8");
		const req = http.request({
			host: "127.0.0.1",
			port: proxy.port,
			path: `http://127.0.0.1:${originPort}${path}`,
			method,
			headers: {
				host: `127.0.0.1:${originPort}`,
				...(payload === null
					? {}
					: {
							"content-type": "application/x-www-form-urlencoded",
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

const postItemsStatus = await viaProxy("POST", "/api/items", "name=widget");
const adminStatus = await viaProxy("GET", "/admin");
await new Promise((r) => setTimeout(r, 200)); // batch writer flush

// --- build, install, enable the signed mutator bundle ------------------------
const { privateKey } = generateKeyPairSync("ed25519");
const entryCode = [
	"// bcArgs: { flow_id: number, method: 'GET' | 'HEAD' | 'OPTIONS' | string }",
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
		name: "Method mutator",
		version: "1.0.0",
		entry: "main.js",
		capabilities: {
			tools: ["get_flow", "send_request"],
			network_class: "read",
		},
		budgets: {
			wall_clock_ms: 15000,
			max_tool_calls: 20,
			max_sends: 3,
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

// --- the agent side ----------------------------------------------------------
const mcp = createMcpServer({ db, blobStore });
const client = new Client({ name: "mutator-demo", version: "0.0.0" });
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
	const flows = await call("list_flows", { limit: 10 });
	const rows = /** @type {Array<any>} */ (flows.json);
	const postItems = rows.find(
		(f) => f.method === "POST" && f.target === "/api/items",
	);
	const admin = rows.find((f) => f.method === "GET" && f.target === "/admin");
	check(
		"recorded flows ready (proxy -> history)",
		postItems !== undefined && admin !== undefined,
		`POST /api/items=${postItems?.status} (origin said ${postItemsStatus}), GET /admin=${admin?.status}`,
	);

	const toGet = await call("invoke_extension", {
		extension_id: "method-mutator",
		arguments: { flow_id: postItems.id, method: "GET" },
	});
	const g = /** @type {any} */ (toGet.json)?.result;
	check(
		"mutate POST /api/items -> GET",
		g?.mutated?.method === "GET" && g?.mutated?.status === 200,
		`${g?.original?.status ?? "?"} (POST) -> ${g?.mutated?.status ?? "?"} (GET) — the 405 was method-gating: FINDING`,
	);
	check(
		"body framing dropped on replay",
		Array.isArray(g?.dropped_headers) &&
			g.dropped_headers.includes("content-length"),
		`dropped: ${JSON.stringify(g?.dropped_headers)}`,
	);

	const toHead = await call("invoke_extension", {
		extension_id: "method-mutator",
		arguments: { flow_id: admin.id, method: "HEAD" },
	});
	const h = /** @type {any} */ (toHead.json)?.result;
	check(
		"mutate GET /admin -> HEAD (header-only probe)",
		h?.mutated?.method === "HEAD" && h?.mutated?.status === adminStatus,
		`GET ${adminStatus} -> HEAD ${h?.mutated?.status}`,
	);

	const toPost = await call("invoke_extension", {
		extension_id: "method-mutator",
		arguments: { flow_id: admin.id, method: "POST" },
	});
	const p = /** @type {any} */ (toPost.json)?.result;
	check(
		"mutate to POST refused by the read class",
		p?.refusal?.includes("extension-read-class") && p?.mutated?.status === null,
		String(p?.refusal ?? "").slice(0, 72),
	);

	// --- the full method matrix: every standard method, one invocation each --
	// allow = GET/HEAD/OPTIONS (safe methods only, read class); everything
	// else must be refused pre-dispatch, proven by the origin hit counter.
	const matrix = [
		["GET", "allow", 200],
		["HEAD", "allow", 200],
		["OPTIONS", "allow", 204],
		["POST", "refuse", null],
		["PUT", "refuse", null],
		["PATCH", "refuse", null],
		["DELETE", "refuse", null],
		["TRACE", "refuse", null],
		["CONNECT", "refuse", null],
	];
	const hitsBefore = originHits;
	/** @type {string[]} */
	const matrixDetails = [];
	let matrixOk = true;
	for (const [method, expect, wantStatus] of matrix) {
		const out = await call("invoke_extension", {
			extension_id: "method-mutator",
			arguments: { flow_id: postItems.id, method },
		});
		const r = /** @type {any} */ (out.json)?.result;
		const sentOk = r?.mutated?.status !== null && r?.refusal === undefined;
		const refused = String(r?.refusal ?? "").includes("extension-read-class");
		const ok =
			expect === "allow"
				? sentOk && r?.mutated?.status === wantStatus
				: refused && r?.mutated?.status === null;
		if (!ok) matrixOk = false;
		matrixDetails.push(
			`${method}:${expect === "allow" ? `sent ${r?.mutated?.status}` : "refused"}`,
		);
	}
	const matrixHits = originHits - hitsBefore;
	check(
		"method matrix (9 methods, one invocation each)",
		matrixOk && matrixHits === 3,
		`${matrixDetails.join(" · ")} — origin saw exactly ${matrixHits} request(s): the 3 allowed sends, never a refused one`,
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
	server.close();
	db.close();
}

console.log("method-mutator extension (Phase 4.1 sample):");
for (const [name, ok, detail] of results) {
	console.log(`  ${ok ? "PASS" : "FAIL"}  ${name} — ${detail}`);
}
console.log(pass ? "\nALL CHECKS PASS" : "\nFAILURES PRESENT");
setTimeout(() => process.exit(pass ? 0 : 1), 100);
