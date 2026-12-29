// `bc ca export` — the operator door for handing the public CA cert to other
// tools (docs/ca.md). Child-process tests prove: a fresh CA directory refuses
// with a typed no-ca error, an existing cert is copied byte-exact with its
// SPKI pin printed, an existing output refuses without --force (and
// overwrites with it), and the private key never appears in the output file
// or the process output.
import { spawn } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { computeSpkiPin } from "../engine/browser/launcher.js";
import { loadOrCreateCa } from "../engine/proxy/tls/ca.js";
import { openDb } from "../engine/store/repo.js";
import { createApiTestApp } from "./helpers/api.js";

/** @type {string[]} */
const tempDirs = [];
afterEach(() => {
	let dir = tempDirs.pop();
	while (dir !== undefined) {
		rmSync(dir, { recursive: true, force: true });
		dir = tempDirs.pop();
	}
});

/** @returns {string} fresh temp root for a CA dir + output file */
function makeRoot() {
	const dir = mkdtempSync(join(tmpdir(), "bc-ca-export-"));
	tempDirs.push(dir);
	return dir;
}

/**
 * @param {string[]} args
 * @returns {Promise<{ code: number | null, text: string }>}
 */
function spawnCa(args) {
	return new Promise((resolvePromise, rejectPromise) => {
		const child = spawn(
			process.execPath,
			[resolve("engine/bin/bc.js"), "ca", ...args],
			{
				cwd: resolve("."),
			},
		);
		/** @type {Buffer[]} */
		const out = [];
		child.stdout.on("data", (chunk) => out.push(chunk));
		child.stderr.on("data", (chunk) => out.push(chunk));
		child.on("error", rejectPromise);
		child.on("exit", (code) =>
			resolvePromise({ code, text: Buffer.concat(out).toString("utf8") }),
		);
	});
}

describe("bc ca export", () => {
	it("refuses with a typed no-ca error when no CA was generated yet", async () => {
		const root = makeRoot();
		const res = await spawnCa([
			"export",
			join(root, "ca.crt"),
			"--ca-dir",
			join(root, "ca"),
		]);
		expect(res.code).toBe(2);
		expect(res.text).toContain("no-ca");
		expect(res.text).not.toContain("PRIVATE KEY");
		expect(existsSync(join(root, "ca.crt"))).toBe(false);
	}, 15_000);

	it("copies the generated cert byte-exact and prints the SPKI pin", async () => {
		const root = makeRoot();
		const caDir = join(root, "ca");
		await loadOrCreateCa(caDir);
		const out = join(root, "out", "ca.crt");
		const res = await spawnCa(["export", out, "--ca-dir", caDir]);
		expect(res.code).toBe(0);
		const certPem = readFileSync(join(caDir, "ca.cert.pem"), "utf8");
		expect(readFileSync(out, "utf8")).toBe(certPem);
		expect(res.text).toContain(computeSpkiPin(certPem));
		expect(res.text).toContain("burpclone-ca");
		// the private key stays in the CA dir, never travels with the export
		expect(existsSync(join(root, "out", "ca.key.pem"))).toBe(false);
	}, 15_000);

	it("refuses to overwrite an existing file without --force", async () => {
		const root = makeRoot();
		const caDir = join(root, "ca");
		await loadOrCreateCa(caDir);
		const out = join(root, "ca.crt");
		writeFileSync(out, "keep me");
		const res = await spawnCa(["export", out, "--ca-dir", caDir]);
		expect(res.code).toBe(1);
		expect(res.text).toContain("output-exists");
		expect(readFileSync(out, "utf8")).toBe("keep me");
	}, 15_000);

	it("overwrites an existing file with --force", async () => {
		const root = makeRoot();
		const caDir = join(root, "ca");
		await loadOrCreateCa(caDir);
		const out = join(root, "ca.crt");
		writeFileSync(out, "stale");
		const res = await spawnCa(["export", out, "--ca-dir", caDir, "--force"]);
		expect(res.code).toBe(0);
		expect(readFileSync(out, "utf8")).toBe(
			readFileSync(join(caDir, "ca.cert.pem"), "utf8"),
		);
	}, 15_000);

	it("never writes or prints the private key", async () => {
		const root = makeRoot();
		const caDir = join(root, "ca");
		await loadOrCreateCa(caDir);
		const out = join(root, "ca.crt");
		const res = await spawnCa(["export", out, "--ca-dir", caDir]);
		expect(res.code).toBe(0);
		expect(readFileSync(out, "utf8")).not.toContain("PRIVATE KEY");
		expect(res.text).not.toContain("PRIVATE KEY");
	}, 15_000);

	it("prints usage for an unknown action", async () => {
		const res = await spawnCa(["poke"]);
		expect(res.code).toBe(1);
		expect(res.text).toContain("usage: bc ca export");
	}, 15_000);
});

describe("GET /v1/ca/cert", () => {
	it("serves the public cert as a download and never the key", async () => {
		const root = makeRoot();
		const caDir = join(root, "ca");
		await loadOrCreateCa(caDir);
		const app = createApiTestApp({
			db: openDb(":memory:"),
			blobStore: null,
			caDir,
		});
		try {
			const res = await app.inject({ method: "GET", url: "/v1/ca/cert" });
			expect(res.statusCode).toBe(200);
			expect(res.headers["content-type"]).toContain(
				"application/x-x509-ca-cert",
			);
			expect(res.headers["content-disposition"]).toContain("burpclone-ca.crt");
			expect(res.body).toBe(readFileSync(join(caDir, "ca.cert.pem"), "utf8"));
			expect(res.body).not.toContain("PRIVATE KEY");
		} finally {
			await app.close();
		}
	});

	it("answers 404 no-ca when no CA was generated yet", async () => {
		const root = makeRoot();
		const app = createApiTestApp({
			db: openDb(":memory:"),
			blobStore: null,
			caDir: join(root, "ca"),
		});
		try {
			const res = await app.inject({ method: "GET", url: "/v1/ca/cert" });
			expect(res.statusCode).toBe(404);
			expect(res.json().error).toBe("no-ca");
		} finally {
			await app.close();
		}
	});
});
