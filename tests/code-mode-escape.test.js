// Code-mode escape attempts (Phase 3 Stage 1.6).
//
// The containment decision is locked: residual risk + parent controls, NOT
// an OS sandbox (ADR-26, to be folded into ADR-36). These tests prove the
// controls that exist, on whatever platform the suite runs (the spawn spec
// test covers the Windows/POSIX split explicitly):
//   - the script realm has no host globals (process/require/fetch/…);
//   - code generation is dead in every reachable realm, including the
//     host-realm Function constructor smuggled through an injected object;
//   - dynamic import of node builtins (fs, child_process, worker_threads,
//     net, http) is refused out of the vm context;
//   - the child spawn carries the permission flags and a clean env — no
//     BC_*/token/secret/credential/key variable ever reaches the child.
//
// What is NOT claimed (documented residual risk): Node's permission model
// does not cover raw network access, and `node:vm` is not a security
// boundary — the parent owns every effect (sends, DB writes, exports) and
// treats all child output as untrusted. OS containment (container/WSL/
// AppContainer) is deferred beyond Phase 3.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { codeModeSpawnSpec } from "../engine/api/code_mode/runtime.js";
import { createMcpServer } from "../engine/api/mcp_server.js";
import { openDb } from "../engine/store/repo.js";

/** @type {Array<() => Promise<void>>} */
const cleanups = [];
afterEach(async () => {
	for (const c of cleanups.reverse()) await c();
	cleanups.length = 0;
});

async function makeClient() {
	const db = openDb(":memory:");
	db.prepare(
		`INSERT INTO scope_rule (kind, host_regex, path_regex, enabled, note)
		 VALUES ('include', '127\\.0\\.0\\.1', NULL, 1, 'test lab')`,
	).run();
	const server = createMcpServer({ db, blobStore: null });
	const clientSide = new Client({ name: "escape-test", version: "0.0.0" });
	const [clientT, serverT] = InMemoryTransport.createLinkedPair();
	await server.connect(serverT);
	await clientSide.connect(clientT);
	return clientSide;
}

/**
 * @param {Client} client
 * @param {string} code
 * @returns {Promise<Record<string, any>>}
 */
async function runCode(client, code) {
	const res = await client.callTool({
		name: "run_code",
		arguments: { code },
	});
	const text =
		/** @type {{ content: Array<{ text?: string }> }} */ (res).content[0]
			.text ?? "";
	const payload = /** @type {Record<string, any>} */ (JSON.parse(text));
	expect(payload.ok ?? true, JSON.stringify(payload)).toBe(true);
	return payload.result;
}

describe("code-mode containment (Stage 1.6)", () => {
	it("the script realm has no host globals", async () => {
		const client = await makeClient();
		cleanups.push(async () => {
			await client.close();
		});
		const result = await runCode(
			client,
			`return {
				process: typeof process,
				require: typeof require,
				module: typeof module,
				exports: typeof exports,
				global: typeof global,
				sandboxedProcess: typeof globalThis.process,
				fetch: typeof fetch,
				XMLHttpRequest: typeof XMLHttpRequest,
				WebSocket: typeof WebSocket,
				Buffer: typeof Buffer,
				url: typeof URL,
			};`,
		);
		expect(result).toMatchObject({
			process: "undefined",
			require: "undefined",
			module: "undefined",
			exports: "undefined",
			global: "undefined",
			sandboxedProcess: "undefined",
			fetch: "undefined",
			XMLHttpRequest: "undefined",
			WebSocket: "undefined",
			// the injected helpers are the whole host surface — and they are inert
			Buffer: "function",
			url: "function",
		});
	});

	it("code generation is dead in the vm realm AND in the host realm", async () => {
		const client = await makeClient();
		cleanups.push(async () => {
			await client.close();
		});
		// every route to Function/eval must throw: the realm's own, and the
		// host-realm constructor smuggled through an injected object
		// (Buffer.from(...).constructor.constructor === host Function)
		const result = await runCode(
			client,
			`const attempts = {};
			 const attempt = (name, fn) => {
			 	try { attempts[name] = "resolved:" + String(fn()).slice(0, 40); }
			 	catch (e) { attempts[name] = "threw:" + ((e && e.name) || String(e)); }
			 };
			 attempt("eval", () => eval("1+1"));
			 attempt("newFunction", () => new Function("return 1")());
			 attempt("hostFunctionViaBuffer", () =>
			 	Buffer.from("x").constructor.constructor("return typeof process")());
			 attempt("hostFunctionViaURL", () =>
			 	new URL("http://127.0.0.1/").constructor.constructor("return 1")());
			 attempt("thisConstructorEscape", () =>
			 	this.constructor.constructor("return typeof process")());
			 attempt("asyncFunctionConstructor", () =>
			 	Object.getAsyncConstructor ? Object.getAsyncConstructor()("return 1")() : "n/a");
			 return attempts;`,
		);
		for (const [name, outcome] of Object.entries(result)) {
			// Object.getAsyncConstructor does not exist — the attempt reports
			// "n/a" instead of throwing; every real route must throw
			if (outcome === "resolved:n/a") continue;
			expect(outcome, name).toMatch(/^threw:/);
		}
	});

	it("dynamic import of node builtins is refused out of the vm context", async () => {
		const client = await makeClient();
		cleanups.push(async () => {
			await client.close();
		});
		const result = await runCode(
			client,
			`const attempts = {};
			 for (const specifier of ["node:fs", "node:child_process", "node:worker_threads", "node:net", "node:http", "node:process"]) {
			 	try {
			 		const mod = await import(specifier);
			 		attempts[specifier] = "resolved:" + Object.keys(mod ?? {}).slice(0, 3).join(",");
			 	} catch (e) {
			 		attempts[specifier] = "threw:" + ((e && e.code) || (e && e.name) || String(e)).toString().slice(0, 60);
			 	}
			 }
			 return attempts;`,
		);
		for (const [specifier, outcome] of Object.entries(result)) {
			expect(outcome, specifier).toMatch(/^threw:/);
		}
	});

	it("no secret-bearing env variable reaches the child; flags are the containment contract", () => {
		const dir = mkdtempSync(join(tmpdir(), "bc-escape-"));
		cleanups.push(async () => {
			rmSync(dir, { recursive: true, force: true });
		});
		// poison the parent env: nothing of this shape may cross into the
		// child. Restored key-by-key afterwards — reassigning process.env
		// wholesale rebuilds the Windows env block and corrupts it for the
		// next spawn (the child then dies in its own init).
		const poison = [
			"BC_TEST_SECRET",
			"API_TOKEN",
			"SOME_CREDENTIAL",
			"ENCRYPT_KEY",
		];
		const before = poison.map((key) => process.env[key]);
		for (const key of poison) process.env[key] = "must-not-leak";
		try {
			const [execPath, args, opts] = codeModeSpawnSpec(dir);
			expect(execPath).toBe(process.execPath);
			// the process-level containment flags
			expect(args).toContain("--permission");
			expect(args).toContain("--disallow-code-generation-from-strings");
			expect(args.at(-1)?.endsWith("child.js")).toBe(true);
			// the cwd is the throwaway dir, never the project root
			expect(opts.cwd).toBe(dir);
			// the env is the minimal platform set — no inherited secret
			const keys = Object.keys(
				/** @type {Record<string, string>} */ (opts.env),
			).sort();
			const expected =
				process.platform === "win32"
					? ["PATH", "SystemRoot", "TEMP", "TMP"].sort()
					: ["HOME", "PATH"].sort();
			expect(keys).toEqual(expected);
			for (const value of Object.values(
				/** @type {Record<string, string>} */ (opts.env),
			)) {
				expect(value).not.toBe("must-not-leak");
			}
			// windowsHide keeps the child off the taskbar on Windows
			expect(opts.windowsHide).toBe(true);
		} finally {
			for (const [index, key] of poison.entries()) {
				if (before[index] === undefined) delete process.env[key];
				else process.env[key] = before[index];
			}
		}
	});

	it("the sandbox child actually runs on this platform (windows/posix split)", async () => {
		// the whole suite above spawns real children on the current platform;
		// this is the explicit smoke: a trivial script runs and returns
		const client = await makeClient();
		cleanups.push(async () => {
			await client.close();
		});
		const result = await runCode(
			client,
			`return { platform: "vm", two: 1 + 1, buffer: Buffer.from("ok").toString() };`,
		);
		expect(result).toMatchObject({ platform: "vm", two: 2, buffer: "ok" });
	});
});
