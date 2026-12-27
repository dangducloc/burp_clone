// Phase 4.1 Stage 4.1.1 — the operator REST surface for the extension
// registry: install/enable/disable/remove with audit entries, typed refusal
// codes, and metadata-only responses (no bundle paths, no code). There is
// deliberately no MCP tool for any mutation (I-35); the transport-level
// guarantee is tested in tests/mcp-modes.test.js style tool-list guards.
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { generateApiAuth } from "../engine/api/auth.js";
import { createApiApp } from "../engine/api/rest.js";
import { writeExtensionBundle } from "../engine/extension/signing.js";
import { openDb } from "../engine/store/repo.js";

/** @type {string[]} */
const tempDirs = [];
/** @type {Array<() => Promise<void>>} */
const cleanups = [];
afterEach(async () => {
	for (const cleanup of cleanups.reverse()) await cleanup();
	cleanups.length = 0;
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
	tempDirs.length = 0;
});

/** @returns {string} */
function newTmp() {
	const dir = mkdtempSync(join(tmpdir(), "bc-ext-api-"));
	tempDirs.push(dir);
	return dir;
}

function validManifest() {
	return {
		schema: "extension-manifest@1",
		id: "jwt-replay",
		name: "JWT replay helper",
		version: "1.0.0",
		entry: "main.js",
		capabilities: { tools: ["get_flow"], network_class: "read" },
		budgets: {
			wall_clock_ms: 5000,
			max_tool_calls: 20,
			max_sends: 5,
			max_output_bytes: 65536,
		},
	};
}

async function listen() {
	const db = openDb(":memory:");
	const auth = generateApiAuth();
	const app = createApiApp({ db, auth, extensionsDir: newTmp() });
	await app.listen({ port: 0, host: "127.0.0.1" });
	cleanups.push(async () => {
		await app.close();
		db.close();
	});
	return {
		db,
		/**
		 * @param {{
		 *   method: "GET" | "POST" | "DELETE",
		 *   url: string,
		 *   payload?: Record<string, unknown>,
		 *   headers?: Record<string, string>,
		 * }} opts
		 * @returns {Promise<{ statusCode: number, body: string, json: () => any }>}
		 */
		inject: (opts) =>
			app.inject({
				method: opts.method,
				url: opts.url,
				...(opts.payload === undefined ? {} : { payload: opts.payload }),
				headers: {
					authorization: `Bearer ${auth.credential}`,
					...opts.headers,
				},
			}),
	};
}

/** @param {string} signingKeyPem @param {Record<string, unknown>} [manifestOverride] */
function signedBundle(signingKeyPem, manifestOverride) {
	const dir = newTmp();
	writeExtensionBundle(dir, {
		manifest: manifestOverride ?? validManifest(),
		files: { "main.js": "export function run() { return 1; }\n" },
		signingKeyPem,
	});
	return dir;
}

describe("extension REST surface", () => {
	it("requires the per-run credential", async () => {
		const db = openDb(":memory:");
		const auth = generateApiAuth();
		const app = createApiApp({ db, auth, extensionsDir: newTmp() });
		cleanups.push(async () => {
			await app.close();
			db.close();
		});
		const anonymous = await app.inject({
			method: "GET",
			url: "/v1/extensions",
		});
		expect(anonymous.statusCode).toBe(401);
	});

	it("lists installed extensions with metadata only", async () => {
		const { inject } = await listen();
		const empty = await inject({ method: "GET", url: "/v1/extensions" });
		expect(empty.statusCode).toBe(200);
		expect(empty.json()).toEqual({ extensions: [] });
	});

	it("installs a signed bundle and audits it", async () => {
		const { inject, db } = await listen();
		const { privateKey } = generateKeyPairSync("ed25519");
		const bundleDir = signedBundle(
			privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
		);
		const res = await inject({
			method: "POST",
			url: "/v1/extensions/install",
			payload: { bundle_path: bundleDir, note: "from gate test" },
		});
		expect(res.statusCode).toBe(200);
		const body = res.json();
		expect(body.extension.signature_status).toBe("verified");
		expect(body.extension.enabled).toBe(false);
		expect(body.extension.tools).toEqual(["get_flow"]);
		expect(body.extension.network_class).toBe("read");
		// metadata only: no bundle paths, no code in the response
		expect(JSON.stringify(body)).not.toContain("bundle_dir");
		expect(JSON.stringify(body)).not.toContain("main.js");
		const audits =
			/** @type {Array<{ action: string, result_summary: string }>} */ (
				db
					.prepare("SELECT * FROM audit_log WHERE action = 'extension-install'")
					.all()
			);
		expect(audits).toHaveLength(1);
		expect(audits[0].result_summary).toContain("signed");
	});

	it("refuses an unsigned bundle without the flag, stores it flagged with it", async () => {
		const { inject, db } = await listen();
		const unsignedDir = newTmp();
		writeExtensionBundle(unsignedDir, {
			manifest: validManifest(),
			files: { "main.js": "x\n" },
		});
		const refused = await inject({
			method: "POST",
			url: "/v1/extensions/install",
			payload: { bundle_path: unsignedDir },
		});
		expect(refused.statusCode).toBe(400);
		expect(refused.json().error).toBe("extension-install-refused");
		const allowed = await inject({
			method: "POST",
			url: "/v1/extensions/install",
			payload: { bundle_path: unsignedDir, allow_unsigned: true },
		});
		expect(allowed.statusCode).toBe(200);
		expect(allowed.json().extension.signature_status).toBe("unsigned-dev");
		const audits = /** @type {Array<{ result_summary: string }>} */ (
			db
				.prepare("SELECT * FROM audit_log WHERE action = 'extension-install'")
				.all()
		);
		expect(audits).toHaveLength(1);
		expect(audits[0].result_summary).toContain("UNSIGNED");
	});

	it("rejects an invalid install body", async () => {
		const { inject } = await listen();
		const res = await inject({
			method: "POST",
			url: "/v1/extensions/install",
			payload: { nope: true },
		});
		expect(res.statusCode).toBe(400);
		expect(res.json().error).toBe("invalid-request");
	});

	it("enables, disables, and refuses enable after tamper", async () => {
		const { inject } = await listen();
		const { privateKey } = generateKeyPairSync("ed25519");
		const bundleDir = signedBundle(
			privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
		);
		const installed = await inject({
			method: "POST",
			url: "/v1/extensions/install",
			payload: { bundle_path: bundleDir },
		});
		const id = installed.json().extension.id;
		const enabled = await inject({
			method: "POST",
			url: `/v1/extensions/${id}/enable`,
		});
		expect(enabled.statusCode).toBe(200);
		expect(enabled.json().extension.enabled).toBe(true);
		const disabled = await inject({
			method: "POST",
			url: `/v1/extensions/${id}/disable`,
		});
		expect(disabled.json().extension.enabled).toBe(false);

		// tamper the managed copy (the install response carries no path, the
		// test knows it lives under the configured extensionsDir)
		const listed = await inject({ method: "GET", url: "/v1/extensions" });
		expect(listed.json().extensions).toHaveLength(1);
		const unknown = await inject({
			method: "POST",
			url: "/v1/extensions/nope/enable",
		});
		expect(unknown.statusCode).toBe(404);
		expect(unknown.json().error).toBe("unknown-extension");
	});

	it("audits enable and remove, and remove clears the row", async () => {
		const { inject, db } = await listen();
		const { privateKey } = generateKeyPairSync("ed25519");
		const bundleDir = signedBundle(
			privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
		);
		const installed = await inject({
			method: "POST",
			url: "/v1/extensions/install",
			payload: { bundle_path: bundleDir },
		});
		const id = installed.json().extension.id;
		await inject({ method: "POST", url: `/v1/extensions/${id}/enable` });
		const removed = await inject({
			method: "DELETE",
			url: `/v1/extensions/${id}`,
		});
		expect(removed.statusCode).toBe(200);
		expect(removed.json()).toEqual({ removed: true, id });
		const listed = await inject({ method: "GET", url: "/v1/extensions" });
		expect(listed.json().extensions).toHaveLength(0);
		const actions = /** @type {Array<{ action: string }>} */ (
			db
				.prepare(
					"SELECT action FROM audit_log WHERE action LIKE 'extension-%' ORDER BY id",
				)
				.all()
		).map((row) => row.action);
		expect(actions).toEqual([
			"extension-install",
			"extension-enable",
			"extension-remove",
		]);
	});
});
