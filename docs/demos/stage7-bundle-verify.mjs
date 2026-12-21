// Stage 7 Gate 3H demo: the deliverable, end to end, through the OPERATOR
// path (`bc bundle`).
//
// A confirmed case + POC template + retest land in the project database; the
// operator exports the offline evidence bundle with their Ed25519 signing key
// (which stays OUTSIDE the bundle), the reviewer verifies hashes + signature
// offline, tampering is detected, the HTML report carries no scripts under a
// strict CSP, and the leak scan finds zero secret shapes in the bytes. A
// second export without a key is honestly labelled integrity-only.

import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createPocTemplate } from "../../engine/cases/poc_v1.js";
import { planRetest } from "../../engine/cases/retest_pack.js";
import { createCase } from "../../engine/cases/service.js";
import { runChain } from "../../engine/chain/execute.js";
import { approveChain } from "../../engine/chain/service.js";
import { addScopeRule, openDb } from "../../engine/store/repo.js";
import { detectSecrets } from "../../engine/tools/redact.js";
import { recordGet } from "../../tests/helpers/flow.js";

const bc = fileURLToPath(new URL("../../engine/bin/bc.js", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "bc-stage7-"));
const dbPath = join(root, "project.sqlite");
const db = openDb(dbPath);
addScopeRule(db, {
	kind: "include",
	hostRegex: "127[.]0[.]0[.]1",
	note: "stage 7",
});

const origin = http.createServer((req, res) => {
	res.writeHead(200, { "content-type": "text/plain" });
	res.end(
		req.url === "/api/download?avatar=1" ? "STAGE7-MARKER" : "benign-content",
	);
});
await new Promise((resolve) => origin.listen(0, "127.0.0.1", resolve));
const port = /** @type {import("node:net").AddressInfo} */ (origin.address())
	.port;

// 1 — a confirmed case with evidence, a POC template and a retest under its
// own approved contract (the Stage 2 → 6 chain of custody)
const baseline = await recordGet(db, port, "/api/profile", {
	host: `127.0.0.1:${port}`,
});
const caseId = createCase(db, {
	title: "Stage 7 demo — reflected XSS in avatar download",
	summary: "attacker marker echo with api_key=AKIAIOSFODNN7EXAMPLE nearby",
	severity: "high",
	baselineFlowId: baseline.flowId,
}).investigation.id;
const poc = createPocTemplate(db, {
	investigationId: caseId,
	name: "avatar xss probe",
	template: {
		version: 1,
		request: {
			method: "GET",
			scheme: "http",
			host: "127.0.0.1",
			port,
			path: "/api/download?avatar=1",
		},
	},
	expectation: { probe_contains: "STAGE7-MARKER" },
});
const retest = planRetest(db, caseId, Number(poc.id), { repetitions: 2 });
approveChain(db, {
	runId: retest.run_id,
	channel: "cli",
	approverRef: "operator@cli",
	expectedContractHash: retest.contract_hash,
	expectedPlanHash: retest.plan_hash,
});
const ran = await runChain(db, null, { runId: retest.run_id });
if (ran.status !== "completed") throw new Error(`retest ended ${ran.status}`);
db.close();
origin.closeAllConnections?.();
await new Promise((resolve) => origin.close(resolve));

// 2 — the operator's signing key lives OUTSIDE the bundle directory
const keyPath = join(root, "operator-signing.key");
const { privateKey } = generateKeyPairSync("ed25519");
writeFileSync(
	keyPath,
	privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
	{ mode: 0o600 },
);

// 3 — `bc bundle export` through the CLI
const bundleDir = join(root, "bundle");
const exported = spawnSync(
	process.execPath,
	[bc, "bundle", "export", "-o", bundleDir, "--db", dbPath, "--key", keyPath],
	{ encoding: "utf8" },
);
if (exported.status !== 0)
	throw new Error(`bundle export failed: ${exported.stderr}`);
console.log(exported.stdout.trim());
if (!existsSync(join(bundleDir, "manifest.json")))
	throw new Error("bundle did not land");

// 4 — the reviewer verifies OFFLINE (hashes + signature)
const verified = spawnSync(
	process.execPath,
	[bc, "bundle", "verify", bundleDir],
	{ encoding: "utf8" },
);
if (verified.status !== 0)
	throw new Error(`bundle verify failed: ${verified.stderr}`);
console.log(verified.stdout.trim().split("\n").slice(-1)[0]);

// 5 — tampering with any file is detected
const reportPath = join(bundleDir, "report.html");
const original = readFileSync(reportPath, "utf8");
writeFileSync(reportPath, original.replace("Stage 7", "Tampered"), "utf8");
const tampered = spawnSync(
	process.execPath,
	[bc, "bundle", "verify", bundleDir],
	{ encoding: "utf8" },
);
if (tampered.status === 0) throw new Error("tampering was not detected");
console.log("tamper check: detected (verify FAIL as expected)");
writeFileSync(reportPath, original, "utf8");

// 6 — the report is script-free under a strict CSP, and the leak scan finds
// nothing in ANY bundle byte (the planted api_key shape stayed out)
const report = readFileSync(reportPath, "utf8");
if (report.includes("<script") || !report.includes("Content-Security-Policy"))
	throw new Error("report is not script-free/CSP'd");
if (!report.includes("api_key=[redacted:field]"))
	throw new Error("the planted api_key shape was not redacted in the report");
for (const entry of readdirSync(bundleDir, {
	recursive: true,
	withFileTypes: true,
})) {
	if (!entry.isFile()) continue;
	const relative = join(entry.parentPath ?? entry.path, entry.name);
	const bytes = readFileSync(relative, "utf8");
	const hits = detectSecrets(bytes);
	if (hits.length > 0)
		throw new Error(`leak check: ${entry.name} carries ${hits[0]?.kind}`);
}
console.log("leak scan: clean (0 secret shapes across the bundle)");

// 7 — without a configured key the manifest is honestly integrity-only
const unsignedDir = join(root, "bundle-unsigned");
const unsigned = spawnSync(
	process.execPath,
	[bc, "bundle", "export", "-o", unsignedDir, "--db", dbPath],
	{ encoding: "utf8" },
);
if (unsigned.status !== 0)
	throw new Error(`integrity-only export failed: ${unsigned.stderr}`);
if (
	!readFileSync(join(unsignedDir, "manifest.json"), "utf8").includes(
		"integrity_only",
	)
)
	throw new Error("unsigned bundle is not labelled integrity-only");
const verifiedUnsigned = spawnSync(
	process.execPath,
	[bc, "bundle", "verify", unsignedDir],
	{ encoding: "utf8" },
);
if (verifiedUnsigned.status !== 0)
	throw new Error(`integrity-only verify failed: ${verifiedUnsigned.stderr}`);
console.log("integrity-only path: labelled + verified (hashes, no signature)");

db.close?.();
rmSync(root, { recursive: true, force: true });
console.log("STAGE 7 BUNDLE VERIFY: PASS");
