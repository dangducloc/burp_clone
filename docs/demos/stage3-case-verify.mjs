// Stage 3 Gate D local demo: baseline -> case -> proof -> explicit retest ->
// redacted export -> snapshot export/merge parity. No lab target is needed.

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportCaseMarkdown } from "../../engine/cases/report.js";
import {
	attachCaseEvidence,
	createCase,
	recordCaseRetest,
} from "../../engine/cases/service.js";
import { sendRaw } from "../../engine/pipeline/sender.js";
import {
	exportProjectSnapshot,
	mergeProjectSnapshot,
} from "../../engine/project/snapshot.js";
import { BlobStore } from "../../engine/store/blobs.js";
import { openDb, savePassiveFindings } from "../../engine/store/repo.js";

const root = mkdtempSync(join(tmpdir(), "bc-stage3-"));
const sourceBlobs = join(root, "source-blobs");
const liveBlobs = join(root, "live-blobs");
const snapshotPath = join(root, "project.sqlite");
mkdirSync(sourceBlobs, { recursive: true });
mkdirSync(liveBlobs, { recursive: true });

const origin = http.createServer((req, res) => {
	const body =
		req.headers["x-retest"] === "mutated" ? "fixed      " : "vulnerable";
	res.writeHead(200, { "content-type": "text/plain", "content-length": 10 });
	res.end(body);
});
await new Promise((resolve) => origin.listen(0, "127.0.0.1", resolve));
const originPort = /** @type {import("node:net").AddressInfo} */ (
	origin.address()
).port;
const sourceDb = openDb(join(root, "source.sqlite"));
sourceDb
	.prepare(
		"INSERT INTO scope_rule (kind, host_regex, enabled) VALUES ('include', '^127\\.0\\.0\\.1$', 1)",
	)
	.run();

const raw = Buffer.from(
	`GET /case HTTP/1.1\r\nHost: 127.0.0.1:${originPort}\r\nConnection: close\r\n\r\n`,
	"latin1",
);
const baseline = await sendRaw({
	db: sourceDb,
	blobStore: new BlobStore(sourceBlobs),
	raw,
	source: "repeater",
	port: originPort,
});
savePassiveFindings(sourceDb, baseline.flowId, [
	{
		id: "demo-check",
		severity: "high",
		title: "Demo finding",
		detail: "proof",
	},
]);
const findingId = Number(
	sourceDb
		.prepare("SELECT id FROM passive_finding WHERE flow_id = ?")
		.get(baseline.flowId).id,
);
const caseId = createCase(sourceDb, {
	title: "Stage 3 demo case",
	summary: "baseline and proof",
	severity: "high",
	baselineFlowId: baseline.flowId,
}).investigation.id;
const withProof = attachCaseEvidence(sourceDb, {
	caseId,
	kind: "passive_finding",
	evidenceId: findingId,
	role: "proof",
	actor: "user",
});
if (withProof.evidence.length !== 2)
	throw new Error("proof evidence was not linked");

const retestRaw = Buffer.from(
	raw
		.toString("latin1")
		.replace("Connection:", "X-Retest: mutated\r\nConnection:"),
	"latin1",
);
const bundle = await recordCaseRetest(sourceDb, new BlobStore(sourceBlobs), {
	caseId,
	baselineFlowId: baseline.flowId,
	raw: retestRaw,
	port: originPort,
	verdict: "vulnerable",
});
const exported = exportCaseMarkdown(
	sourceDb,
	new BlobStore(sourceBlobs),
	bundle.case,
);
if (!exported.includes("equal=false") || exported.includes("topsecret")) {
	throw new Error("case report failed redaction/comparison assertions");
}

const snapshotStats = exportProjectSnapshot(
	sourceDb,
	sourceBlobs,
	snapshotPath,
);
const live = openDb(join(root, "live.sqlite"));
const merged = mergeProjectSnapshot(live, liveBlobs, snapshotPath);
if (
	merged.investigations !== 1 ||
	merged.evidence_links !== 3 ||
	merged.flow_relations !== 1
) {
	throw new Error("snapshot merge lost case evidence");
}
if (
	live
		.prepare(
			"SELECT COUNT(*) AS n FROM evidence_link WHERE kind = 'flow' AND role = 'baseline'",
		)
		.get().n !== 1
) {
	throw new Error("case baseline did not remap to the imported flow");
}

console.log("STAGE 3 CASE VERIFY: PASS");
console.log(`snapshot: ${JSON.stringify({ ...snapshotStats, merged })}`);
sourceDb.close();
live.close();
origin.closeAllConnections?.();
await new Promise((resolve) => origin.close(resolve));
rmSync(root, { recursive: true, force: true });
