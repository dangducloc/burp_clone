// Stage 7 — the deliverable: the self-contained HTML report (no scripts,
// strict CSP, deterministic bytes, shared redaction pipeline) and the offline
// evidence bundle (hashes + Ed25519 signature or an explicit integrity-only
// label; the leak check refuses the export when a secret shape survives).

import { generateKeyPairSync } from "node:crypto";
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { recordCaseRetest } from "../engine/cases/service.js";
import {
	buildEvidenceBundle,
	leakCheck,
	verifyBundle,
	writeBundle,
} from "../engine/report/bundle.js";
import { renderHtmlReport } from "../engine/report/html_report.js";
import { addScopeRule, openDb } from "../engine/store/repo.js";
import { recordGet } from "./helpers/flow.js";

/** @type {string[]} */
const tempDirs = [];
/** @type {Array<import("better-sqlite3").Database>} */
const dbs = [];
/** @type {Array<import("node:http").Server>} */
const servers = [];
afterEach(async () => {
	for (const db of dbs) db.close();
	dbs.length = 0;
	for (const server of servers) {
		server.closeAllConnections?.();
		await new Promise((resolve) => server.close(resolve));
	}
	servers.length = 0;
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
	tempDirs.length = 0;
});

function fixture() {
	const root = mkdtempSync(join(tmpdir(), "bc-stage7-"));
	tempDirs.push(root);
	const db = openDb(join(root, "project.sqlite"));
	dbs.push(db);
	addScopeRule(db, {
		kind: "include",
		hostRegex: "127[.]0[.]0[.]1",
		note: "stage 7",
	});
	return { root, db };
}

/** @param {number} port @param {string} body */
async function makeOrigin(port, body) {
	const { createServer } = await import("node:http");
	const server = createServer((_req, res) => {
		res.writeHead(200, { "content-type": "text/plain" });
		res.end(body);
	});
	await new Promise((resolve) =>
		server.listen(port, "127.0.0.1", () => resolve(undefined)),
	);
	servers.push(server);
	return server;
}

describe("HTML report (Stage 7)", () => {
	it("renders a script-free, CSP'd, redacted, deterministic document", async () => {
		const { db, root } = fixture();
		const origin = await makeOrigin(0, "BLOOD-7XSS-MARKER");
		const port = /** @type {import("node:net").AddressInfo} */ (
			origin.address()
		).port;
		const baseline = await recordGet(db, port, "/api/profile", {
			host: `127.0.0.1:${port}`,
		});
		const { createCase } = await import("../engine/cases/service.js");
		const caseId = createCase(db, {
			title: "Reflected XSS <script>alert(1)</script>",
			summary:
				"attacker controlled marker with secret=abcdef and Bearer tok123",
			severity: "high",
			baselineFlowId: baseline.flowId,
		}).investigation.id;
		await recordCaseRetest(db, null, {
			caseId,
			baselineFlowId: baseline.flowId,
			raw: Buffer.from(
				`GET /api/profile HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`,
				"latin1",
			),
			port,
			verdict: "vulnerable",
		});
		const { getCase } = await import("../engine/cases/service.js");
		const bundle = /** @type {Record<string, any>} */ (getCase(db, caseId));
		const html = renderHtmlReport(db, null, [bundle]);
		expect(html).toContain('http-equiv="Content-Security-Policy"');
		expect(html).toMatch(/default-src 'none'/);
		expect(html).not.toContain("<script");
		expect(html).not.toContain("onclick=");
		// escaping + redaction: the injected tags are entities, secret shapes
		// are masked before escaping
		expect(html).toContain("&lt;script&gt;");
		expect(html).not.toContain("secret=abcdef");
		expect(html).toContain("secret=[redacted:");
		expect(html).not.toContain("Bearer tok123");
		// the retest is on the timeline and the appendix explains the semantics
		expect(html).toContain("Baseline #");
		expect(html).toContain("operator override");
		// deterministic bytes: same data → identical document
		const again = renderHtmlReport(db, null, [bundle]);
		expect(again).toBe(html);
		void root;
	});
});

describe("evidence bundle (Stage 7)", () => {
	it("builds, writes and verifies a signed bundle offline", async () => {
		const { db, root } = fixture();
		const origin = await makeOrigin(0, "content");
		const port = /** @type {import("node:net").AddressInfo} */ (
			origin.address()
		).port;
		const baseline = await recordGet(db, port, "/api/profile", {
			host: `127.0.0.1:${port}`,
		});
		const { createCase } = await import("../engine/cases/service.js");
		const caseId = createCase(db, {
			title: "bundle case",
			baselineFlowId: baseline.flowId,
		}).investigation.id;
		// no verdict → the manifest records "unrecorded" honestly
		const { privateKey } = generateKeyPairSync("ed25519");
		const keyPem = privateKey
			.export({ format: "pem", type: "pkcs8" })
			.toString();
		const first = buildEvidenceBundle(db, null, {
			generatedAt: 1_767_000_000_000,
			signingKeyPem: keyPem,
		});
		const dir = join(root, "bundle");
		const written = writeBundle(dir, first.files);
		expect(written.integrity_only).toBe(false);
		const files = readdirSync(dir, { recursive: true }).map(String);
		expect(files).toContain("report.html");
		expect(files).toContain(join("cases", `case-${caseId}.md`));
		expect(files).toContain("VERIFICATION.txt");
		expect(files).toContain("manifest.json");
		const result = verifyBundle(dir);
		expect(result.valid).toBe(true);
		expect(result.integrity_only).toBe(false);
		expect(result.checked).toContain("signature (ed25519)");
		// tampering with a file is detected by the hash check
		writeFileSync(
			join(dir, "report.html"),
			readFileSync(join(dir, "report.html"), "utf8").replace(
				"bundle case",
				"tampered",
			),
			"utf8",
		);
		const tampered = verifyBundle(dir);
		expect(tampered.valid).toBe(false);
		expect(tampered.problems.join("\n")).toContain(
			"report.html: hash mismatch",
		);
	});

	it("labels the manifest integrity-only without a signing key", () => {
		const { db, root } = fixture();
		const { files } = buildEvidenceBundle(db, null, {
			generatedAt: 1_767_000_000_000,
		});
		expect(files["manifest.json"]).toContain("integrity_only");
		expect(files["manifest.json"]).not.toContain("signature_b64");
		const dir = join(root, "unsigned");
		writeBundle(dir, files);
		const result = verifyBundle(dir);
		expect(result.valid).toBe(true);
		expect(result.integrity_only).toBe(true);
	});

	it("refuses the export when a secret shape survives in the bytes", () => {
		const problems = leakCheck({
			"report.html": "<p>fine</p>",
			"cases/leak.md": "Authorization: Bearer abcdef123456",
		});
		expect(problems.join("\n")).toContain('secret shape "token"');
		// writeBundle fails closed: nothing is written
		const dir = join(
			tempDirs[0] ?? mkdtempSync(join(tmpdir(), "bc-leak-")),
			"no",
		);
		expect(() =>
			writeBundle(dir, {
				"report.html": "<p>x</p>",
				"cases/l.md": "password=hunter2",
			}),
		).toThrow(/bundle-export-refused/);
		expect(existsSync(dir)).toBe(false);
	});
});
