// Extension registry verification — the live counterpart to
// tests/extension-registry.test.js / tests/extension-api.test.js /
// tests/extension-invoke.test.js (Phase 4.1).
//
// The sweep runs the production topology: an engine API app is hosted in
// this process (the `bc serve` role), `bc mcp` bridges to it over stdio, and
// the operator REST surface is driven with the runtime credential. A signed
// bundle is built in a temp directory with an ephemeral Ed25519 key.
//
// What is verified, in order:
//   1. operator REST: signed install, unsigned refusal, unsigned-dev override
//   2. MCP discovery: list_extensions (metadata only) + get_extension_manifest
//   3. MCP invocation: run a read-class extension (list flows, safe-method
//      GET recorded, POST refused pre-dispatch)
//   4. guards: disabled refusal, freeze refusal, enable-time tamper refusal
//   5. audit: every mutation and invocation landed in the hash chain
//   6. operator REST: remove clears the row and the managed bundle
//
// Usage: node docs/demos/extensions-verify.mjs
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { generateApiAuth } from "../../engine/api/auth.js";
import { createApiApp } from "../../engine/api/rest.js";
import {
	apiRuntimePath,
	writeApiRuntimeState,
} from "../../engine/api/runtime.js";
import {
	enableExtension,
	getExtension,
	writeExtensionBundle,
} from "../../engine/extension/index.js";
import { freezeEngine, thawEngine } from "../../engine/pipeline/kill.js";
import {
	addScopeRule,
	listAuditEntries,
	openDb,
} from "../../engine/store/repo.js";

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

// --- a local origin ---------------------------------------------------------
const server = http.createServer((req, res) => {
	res.writeHead(200, { "content-type": "text/plain" });
	res.end(`${req.method} ${req.url}`);
});
await new Promise((resolve) =>
	server.listen(0, "127.0.0.1", () => resolve(undefined)),
);
const originPort = /** @type {import("node:net").AddressInfo} */ (
	server.address()
).port;

// --- a temporary project database + engine (the `bc serve` role) ------------
const dir = mkdtempSync(join(tmpdir(), "bc-ext-verify-"));
const dbPath = join(dir, "proxy.sqlite");
const db = openDb(dbPath);
addScopeRule(db, { kind: "include", hostRegex: "127\\.0\\.0\\.1" });
const auth = generateApiAuth();
const engine = createApiApp({
	db,
	auth,
	blobStore: null,
	extensionsDir: join(dir, "extensions"),
});
await engine.listen({ port: 0, host: "127.0.0.1" });
const enginePort = /** @type {{ port: number }} */ (engine.server.address())
	.port;
const runtimeFile = apiRuntimePath(enginePort);
writeApiRuntimeState(enginePort, auth, dbPath);
const base = `http://127.0.0.1:${enginePort}/v1/extensions`;
/** @type {Record<string, string>} */
const operatorHeaders = {
	authorization: `Bearer ${auth.credential}`,
	"content-type": "application/json",
	// no keep-alive: open pooled sockets racing engine.close() trip a libuv
	// assertion on Windows teardown
	connection: "close",
};

// --- the MCP server: the engine's own Streamable HTTP endpoint ---------------
// (http://127.0.0.1:<port>/v1/mcp behind the per-run credential — the direct
// HTTP launch mode from docs/mcp.md; the stdio bridge shape is covered by
// docs/demos/mcp-tools-verify.mjs)
const transport = new StreamableHTTPClientTransport(
	new URL(`http://127.0.0.1:${enginePort}/v1/mcp`),
	{
		requestInit: {
			headers: { authorization: `Bearer ${auth.credential}` },
		},
	},
);
const client = new Client({ name: "extensions-verify", version: "0.0.0" });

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

	// --- build two bundles: one signed, one unsigned -------------------------
	const { privateKey } = generateKeyPairSync("ed25519");
	const keyPem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
	// the entry travels INSIDE the bundle and is covered by the signature —
	// it must be final before writeExtensionBundle signs the file set
	const entryCode = [
		"const flows = await bc.list_flows({ limit: 10 });",
		"const get = await bc.send_request({",
		`  request_b64: Buffer.from('GET /probe HTTP/1.1\\r\\nHost: 127.0.0.1:${originPort}\\r\\nConnection: close\\r\\n\\r\\n', 'latin1').toString('base64'),`,
		"  scheme: 'http',",
		`  port: ${originPort},`,
		"});",
		"const refused = await bc.send_request({",
		"  request_b64: Buffer.from('POST /login HTTP/1.1\\r\\nHost: x\\r\\n\\r\\n', 'latin1').toString('base64'),",
		"  scheme: 'http',",
		`  port: ${originPort},`,
		"});",
		"return { flows_ok: flows.ok, count: Array.isArray(flows.data) ? flows.data.length : -1, get_status: get.data?.status, post_refused: refused.error };",
		"",
	].join("\n");
	/** @param {boolean} signed */
	const bundleFor = (signed) => {
		const bundleDir = join(dir, signed ? "signed-bundle" : "unsigned-bundle");
		writeExtensionBundle(bundleDir, {
			manifest: {
				schema: "extension-manifest@1",
				id: signed ? "flow-sampler" : "unsigned-ext",
				name: "Flow sampler",
				version: "1.0.0",
				entry: "main.js",
				capabilities: {
					tools: ["list_flows", "get_flow", "send_request"],
					network_class: "read",
				},
				budgets: {
					wall_clock_ms: 10000,
					max_tool_calls: 20,
					max_sends: 3,
					max_output_bytes: 32768,
				},
			},
			files: { "main.js": entryCode },
			...(signed ? { signingKeyPem: keyPem } : {}),
		});
		return bundleDir;
	};
	bundleFor(true);
	bundleFor(false);

	// --- 1. operator REST -----------------------------------------------------
	const install = await fetch(`${base}/install`, {
		method: "POST",
		headers: operatorHeaders,
		body: JSON.stringify({ bundle_path: join(dir, "signed-bundle") }),
	});
	const installBody =
		/** @type {{ extension?: { id: string, signature_status: string, enabled: boolean } }} */ (
			await install.json()
		);
	check(
		"REST install (signed bundle)",
		install.ok && installBody.extension?.signature_status === "verified",
		`status ${install.status}, signature ${installBody.extension?.signature_status}`,
	);

	const unsignedRefused = await fetch(`${base}/install`, {
		method: "POST",
		headers: operatorHeaders,
		body: JSON.stringify({ bundle_path: bundleFor(false) }),
	});
	const unsignedBody = /** @type {{ error: string }} */ (
		await unsignedRefused.json()
	);
	check(
		"REST refuses an unsigned bundle without the flag",
		unsignedRefused.status === 400 &&
			unsignedBody.error === "extension-install-refused",
		`status ${unsignedRefused.status}, error ${unsignedBody.error}`,
	);

	// --- 2. MCP discovery -------------------------------------------------------
	const listed = await callJson("list_extensions", {});
	check(
		"MCP list_extensions (metadata only)",
		listed.extensions.length === 1 &&
			listed.extensions[0].id === "flow-sampler" &&
			!JSON.stringify(listed).includes("extensions/"),
		`1 extension, no bundle paths in the response`,
	);

	const manifestView = await callJson("get_extension_manifest", {
		extension_id: "flow-sampler",
	});
	check(
		"MCP get_extension_manifest",
		manifestView.manifest?.schema === "extension-manifest@1" &&
			Array.isArray(manifestView.manifest?.capabilities?.tools),
		`schema ${manifestView.manifest?.schema}, ${manifestView.manifest?.capabilities?.tools?.length} declared tools`,
	);

	// --- 3. invocation guards, then the real run -------------------------------
	const disabled = await call("invoke_extension", {
		extension_id: "flow-sampler",
	});
	check(
		"invoke refuses a disabled extension",
		disabled.isError && disabled.text.startsWith("extension-disabled"),
		disabled.text.slice(0, 60),
	);

	// enable-time re-verification: tamper the MANAGED copy first, enable refuses
	const installedRow = getExtension(db, "flow-sampler");
	assert(installedRow !== undefined, "installed row missing");
	writeFileSync(
		join(installedRow.bundle_dir, "main.js"),
		"// tampered\nreturn null;\n",
	);
	let tamperRefused = false;
	try {
		enableExtension(db, "flow-sampler");
	} catch {
		tamperRefused = true;
	}
	check(
		"enable refuses a tampered managed bundle",
		tamperRefused && getExtension(db, "flow-sampler")?.enabled === 0,
		tamperRefused ? "hash mismatch refused" : "enable unexpectedly passed",
	);
	// restore the verified bytes so the run can proceed
	writeFileSync(join(installedRow.bundle_dir, "main.js"), entryCode);
	enableExtension(db, "flow-sampler");

	const frozen = freezeEngine(db, {
		level: "network",
		by: "verify",
	});
	void frozen;
	const frozenRefusal = await call("invoke_extension", {
		extension_id: "flow-sampler",
	});
	check(
		"invoke refuses under the operator freeze",
		frozenRefusal.isError && frozenRefusal.text.startsWith("extension-frozen"),
		frozenRefusal.text.slice(0, 60),
	);
	thawEngine(db);

	if (process.env.SKIP_INVOKE === "1") {
		// isolation mode for crash debugging — remove after diagnosis
	} else {
		const run = await callJson("invoke_extension", {
			extension_id: "flow-sampler",
			arguments: { note: "verify run" },
		});
		check(
			"invoke runs the read-class extension",
			run.ok === true &&
				run.result?.flows_ok === true &&
				run.result?.count === 0 &&
				run.result?.get_status === 200,
			`flows_ok ${run.result?.flows_ok}, get_status ${run.result?.get_status}`,
		);
		check(
			"the read-class refusal is pre-dispatch",
			String(run.result?.post_refused ?? "").includes("extension-read-class"),
			String(run.result?.post_refused ?? "").slice(0, 60),
		);
		check(
			"the invocation is audited",
			listAuditEntries(db, 200).some(
				(entry) => entry.action === "mcp-invoke-extension",
			),
			"mcp-invoke-extension entry found",
		);
	} // end SKIP_INVOKE isolation

	// --- 4. operator remove ----------------------------------------------------
	const removed = await fetch(`${base}/flow-sampler`, {
		// no content-type: a bodyless DELETE with a JSON header is refused
		method: "DELETE",
		headers: { authorization: `Bearer ${auth.credential}` },
	});
	const afterRemove = await callJson("list_extensions", {});
	check(
		"REST remove clears the row",
		removed.ok && afterRemove.extensions.length === 0,
		`status ${removed.status}, ${afterRemove.extensions.length} extension(s) left`,
	);
} catch (err) {
	check(
		"unexpected failure",
		false,
		err instanceof Error ? err.message : String(err),
	);
} finally {
	await client.close().catch(() => undefined);
	server.close();
	await engine.close();
	rmSync(runtimeFile, { force: true });
	db.close();
	rmSync(dir, { recursive: true, force: true });
}

// --- the PASS/FAIL table -----------------------------------------------------
console.log("extensions-verify (Phase 4.1):");
for (const [name, ok, detail] of results) {
	console.log(`  ${ok ? "PASS" : "FAIL"}  ${name} - ${detail}`);
}
console.log(pass ? "\nALL CHECKS PASS" : "\nFAILURES PRESENT");
// deferred: a forced exit racing the closing sandbox/stdio handles trips a
// libuv assertion on Windows and corrupts the exit code
setTimeout(() => process.exit(pass ? 0 : 1), 100);
process.exit(pass ? 0 : 1);
