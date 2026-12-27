// Phase 4.1 Stage 4.1.0 — the extension registry (PLAN.phase4.md): manifest
// schema strictness, signed bundle install, tamper refusal, the unsigned-dev
// flag, and the enable-time re-verification gate (I-37). The registry has no
// MCP surface — mutation is operator CLI/REST only (I-35, wired in 4.1.1).
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	disableExtension,
	enableExtension,
	getExtension,
	installExtensionFromBundle,
	listExtensions,
	removeExtension,
} from "../engine/extension/index.js";
import { validateExtensionManifest } from "../engine/extension/manifest.js";
import {
	verifyExtensionBundle,
	writeExtensionBundle,
} from "../engine/extension/signing.js";
import { SNAPSHOT_TABLE_POLICY } from "../engine/project/snapshot_policy.js";
import { openDb } from "../engine/store/repo.js";

/** @type {string[]} */
const tempDirs = [];
/** @type {Array<import("better-sqlite3").Database>} */
const dbs = [];
afterEach(() => {
	for (const db of dbs) db.close();
	dbs.length = 0;
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
	tempDirs.length = 0;
});

/** @returns {string} */
function newTmp() {
	const dir = mkdtempSync(join(tmpdir(), "bc-ext-"));
	tempDirs.push(dir);
	return dir;
}

function keyPair() {
	const { publicKey, privateKey } = generateKeyPairSync("ed25519");
	return {
		privatePem: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
		publicPem: publicKey.export({ format: "pem", type: "spki" }).toString(),
	};
}

/** @returns {Record<string, unknown>} */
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

/**
 * @param {Record<string, unknown>} manifest
 * @param {{ signingKeyPem?: string }} [opts]
 */
function makeBundle(manifest, opts = {}) {
	const dir = newTmp();
	writeExtensionBundle(dir, {
		manifest,
		files: { "main.js": "export function run() { return 1; }\n" },
		signingKeyPem: opts.signingKeyPem,
	});
	return dir;
}

/** @param {import("better-sqlite3").Database} db @param {string} bundleDir @param {{ allowUnsigned?: boolean }} [opts] */
function install(db, bundleDir, opts = {}) {
	return installExtensionFromBundle(db, {
		bundleDir,
		extensionsDir: newTmp(),
		installedBy: "test",
		...opts,
	});
}

describe("extension manifest schema", () => {
	it("accepts a valid extension-manifest@1", () => {
		const parsed = validateExtensionManifest(validManifest());
		expect(parsed.ok).toBe(true);
		if (parsed.ok) expect(parsed.manifest.id).toBe("jwt-replay");
	});

	it("rejects unknown fields (strict)", () => {
		const parsed = validateExtensionManifest({
			...validManifest(),
			extra: "not in the schema",
		});
		expect(parsed.ok).toBe(false);
		if (!parsed.ok) expect(parsed.errors.join(" ")).toMatch(/extra/);
	});

	it("rejects an unknown network class", () => {
		const manifest = validManifest();
		manifest.capabilities = { tools: [], network_class: "root" };
		expect(validateExtensionManifest(manifest).ok).toBe(false);
	});

	it("rejects a traversal entry path", () => {
		const manifest = validManifest();
		manifest.entry = "sub/../../escape.js";
		expect(validateExtensionManifest(manifest).ok).toBe(false);
	});

	it("rejects a missing budgets block", () => {
		const manifest = validManifest();
		delete manifest.budgets;
		expect(validateExtensionManifest(manifest).ok).toBe(false);
	});
});

describe("extension install", () => {
	it("installs a signed bundle disabled and verified", () => {
		const { privatePem } = keyPair();
		const bundleDir = makeBundle(validManifest(), {
			signingKeyPem: privatePem,
		});
		const db = openDb(":memory:");
		dbs.push(db);
		const row = install(db, bundleDir);
		expect(row.signature_status).toBe("verified");
		expect(row.enabled).toBe(0);
		expect(row.key_fingerprint).toMatch(/^sha256:/);
		expect(row.manifest_hash).toMatch(/^[0-9a-f]{64}$/);
		expect(row.bundle_hash).toBe(verifyExtensionBundle(bundleDir).bundleHash);
		// the managed copy is a complete, independently verifiable bundle
		expect(verifyExtensionBundle(row.bundle_dir).signature_status).toBe(
			"verified",
		);
		expect(getExtension(db, "jwt-replay")).toBeDefined();
	});

	it("refuses a duplicate id", () => {
		const { privatePem } = keyPair();
		const db = openDb(":memory:");
		dbs.push(db);
		install(db, makeBundle(validManifest(), { signingKeyPem: privatePem }));
		expect(() =>
			install(db, makeBundle(validManifest(), { signingKeyPem: privatePem })),
		).toThrow(/already installed/);
	});

	it("refuses an unsigned bundle without the dev flag, stores it flagged with the flag", () => {
		const bundleDir = makeBundle(validManifest());
		const db = openDb(":memory:");
		dbs.push(db);
		expect(() => install(db, bundleDir)).toThrow(/not signed/);
		const row = install(db, bundleDir, { allowUnsigned: true });
		expect(row.signature_status).toBe("unsigned-dev");
	});

	it("refuses a tampered code file (hash mismatch)", () => {
		const { privatePem } = keyPair();
		const bundleDir = makeBundle(validManifest(), {
			signingKeyPem: privatePem,
		});
		writeFileSync(
			join(bundleDir, "main.js"),
			"export function run() { return 2; }\n",
		);
		const db = openDb(":memory:");
		dbs.push(db);
		expect(() => install(db, bundleDir)).toThrow(/hash mismatch/);
	});

	it("refuses a tampered manifest (signature verify)", () => {
		const { privatePem } = keyPair();
		const bundleDir = makeBundle(validManifest(), {
			signingKeyPem: privatePem,
		});
		const manifest = validManifest();
		manifest.name = "Renamed after signing";
		writeFileSync(
			join(bundleDir, "manifest.json"),
			`${JSON.stringify(manifest, null, "\t")}\n`,
		);
		const db = openDb(":memory:");
		dbs.push(db);
		expect(() => install(db, bundleDir)).toThrow(/extension-install-refused/);
	});

	it("refuses a manifest that fails the schema", () => {
		const { privatePem } = keyPair();
		const manifest = validManifest();
		delete manifest.budgets;
		const bundleDir = makeBundle(manifest, { signingKeyPem: privatePem });
		const db = openDb(":memory:");
		dbs.push(db);
		expect(() => install(db, bundleDir)).toThrow(/manifest invalid/);
	});
});

describe("extension enable / disable", () => {
	it("enables and disables, and the enabled filter follows", () => {
		const { privatePem } = keyPair();
		const db = openDb(":memory:");
		dbs.push(db);
		const row = install(
			db,
			makeBundle(validManifest(), { signingKeyPem: privatePem }),
		);
		expect(listExtensions(db, { enabledOnly: true })).toHaveLength(0);
		expect(enableExtension(db, row.id).enabled).toBe(1);
		expect(listExtensions(db, { enabledOnly: true })).toHaveLength(1);
		expect(disableExtension(db, row.id).enabled).toBe(0);
	});

	it("refuses enable when the managed bundle was tampered", () => {
		const { privatePem } = keyPair();
		const db = openDb(":memory:");
		dbs.push(db);
		const row = install(
			db,
			makeBundle(validManifest(), { signingKeyPem: privatePem }),
		);
		writeFileSync(
			join(row.bundle_dir, "main.js"),
			"export function run() { return 99; }\n",
		);
		expect(() => enableExtension(db, row.id)).toThrow(
			/extension-enable-refused/,
		);
		expect(getExtension(db, row.id)?.enabled).toBe(0);
	});

	it("refuses enable when the managed signature is stripped", () => {
		const { privatePem } = keyPair();
		const db = openDb(":memory:");
		dbs.push(db);
		const row = install(
			db,
			makeBundle(validManifest(), { signingKeyPem: privatePem }),
		);
		rmSync(join(row.bundle_dir, "signature.json"));
		expect(() => enableExtension(db, row.id)).toThrow(
			/extension-enable-refused/,
		);
	});

	it("refuses enable when the managed bundle directory is gone", () => {
		const { privatePem } = keyPair();
		const db = openDb(":memory:");
		dbs.push(db);
		const row = install(
			db,
			makeBundle(validManifest(), { signingKeyPem: privatePem }),
		);
		rmSync(row.bundle_dir, { recursive: true, force: true });
		expect(() => enableExtension(db, row.id)).toThrow(/missing/);
	});

	it("refuses enable for an unknown id", () => {
		const db = openDb(":memory:");
		dbs.push(db);
		expect(() => enableExtension(db, "nope")).toThrow(/unknown id/);
	});
});

describe("extension remove", () => {
	it("removes the row and the managed directory", () => {
		const { privatePem } = keyPair();
		const db = openDb(":memory:");
		dbs.push(db);
		const extensionsDir = newTmp();
		const row = installExtensionFromBundle(db, {
			bundleDir: makeBundle(validManifest(), { signingKeyPem: privatePem }),
			extensionsDir,
			installedBy: "test",
		});
		expect(existsSync(row.bundle_dir)).toBe(true);
		expect(removeExtension(db, { id: row.id, extensionsDir }).removed).toBe(
			true,
		);
		expect(existsSync(row.bundle_dir)).toBe(false);
		expect(getExtension(db, row.id)).toBeUndefined();
	});

	it("refuses an unknown id", () => {
		const db = openDb(":memory:");
		dbs.push(db);
		expect(() =>
			removeExtension(db, { id: "nope", extensionsDir: newTmp() }),
		).toThrow(/unknown id/);
	});
});

describe("snapshot exclusion", () => {
	it("the registry is machine-local: absent from the snapshot policy (I-39)", () => {
		expect(SNAPSHOT_TABLE_POLICY.extension).toBeUndefined();
	});
});
