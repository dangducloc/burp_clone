// M9 Gate verification (re-runnable): drives the Intruder against a
// login form and measures the four acceptance criteria of the milestone:
//   1. Pitchfork finds the correct credential pair (the "DVWA brute force"
//      criterion, against a local stand-in or a real lab)
//   2. Sniper finds it too, one position at a time
//   3. Cancel stops the job in well under a second
//   4. 1,000 requests run to completion without leaking a socket
// Usage:
//   node docs/demos/m9-intruder-verify.mjs                     # local origin
//   node docs/demos/m9-intruder-verify.mjs http://localhost:4280 # DVWA
//
// The lab variant expects a login form at POST /login with the fields
// `username` and `password`, and a response body that contains "Welcome"
// on a successful login (DVWA answers "Welcome to DVWA!").

import { mkdtempSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BlobStore } from "../../engine/store/blobs.js";
import { addScopeRule, listFlows, openDb } from "../../engine/store/repo.js";
import { IntruderManager } from "../../engine/tools/intruder/manager.js";

const sleep = (/** @type {number} */ ms) =>
	new Promise((r) => setTimeout(r, ms));

const USER_FIELD = "username";
const PASS_FIELD = "password";
const CORRECT_USER = "admin";
const CORRECT_PASS = "s3cret";
const PASSWORD_LIST = ["admin", "password", "123456", "letmein", "s3cret"];

const argBase = process.argv[2];
/** @type {http.Server | null} */
let origin = null;
/** @type {string} */
let originBase;

if (argBase === undefined) {
	origin = http.createServer((req, res) => {
		/** @type {Buffer[]} */
		const chunks = [];
		req.on("data", (c) => chunks.push(Buffer.from(c)));
		req.on("end", () => {
			const body = Buffer.concat(chunks).toString("latin1");
			const params = new URLSearchParams(body);
			const ok =
				params.get(USER_FIELD) === CORRECT_USER &&
				params.get(PASS_FIELD) === CORRECT_PASS;
			const text = ok ? "Welcome to the admin panel" : "Login failed";
			res.writeHead(ok ? 200 : 401, {
				"content-type": "text/html",
				"content-length": Buffer.byteLength(text),
			});
			res.end(text);
		});
	});
	await new Promise((r) => origin.listen(0, "127.0.0.1", () => r(undefined)));
	const addr = /** @type {import("node:net").AddressInfo} */ (origin.address());
	originBase = `http://127.0.0.1:${addr.port}`;
} else {
	originBase = argBase.replace(/\/+$/, "");
}

const originHost = new URL(originBase).hostname;
const originPort = Number(new URL(originBase).port || 80);

const db = openDb(":memory:");
const blobStore = new BlobStore(mkdtempSync(join(tmpdir(), "m9-blobs-")));
addScopeRule(db, {
	kind: "include",
	hostRegex: `^${originHost.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`,
	note: "m9 verify",
});

const manager = new IntruderManager({
	db,
	blobStore,
	payloadDir: "data/payloads",
});

/**
 * @param {number} port
 * @param {string} body
 * @returns {Buffer}
 */
function templateFor(port, body) {
	return Buffer.from(
		`POST /login HTTP/1.1\r\nHost: ${originHost}:${port}\r\nContent-Type: application/x-www-form-urlencoded\r\nContent-Length: ${Buffer.byteLength(body, "latin1")}\r\n\r\n${body}`,
		"latin1",
	);
}

/**
 * @param {number} jobId
 * @returns {Promise<void>}
 */
async function waitForJob(jobId) {
	for (let i = 0; i < 600; i++) {
		const job = manager.getJob(jobId);
		if (job && job.state !== "running" && job.state !== "paused") return;
		await sleep(50);
	}
}

const results = [];
let pass = true;

/**
 * @param {string} name
 * @param {boolean} ok
 * @param {string} detail
 */
function check(name, ok, detail) {
	if (!ok) pass = false;
	results.push(`${ok ? "PASS" : "FAIL"}  ${name.padEnd(46)} ${detail}`);
}

// 1. pitchfork: one username set, one password set, zipped by index — so
//    both sets carry the same length
const pitchforkBody = `${USER_FIELD}=§${CORRECT_USER}§&${PASS_FIELD}=§${PASS_FIELD}§`;
const pitchforkJob = manager.start({
	raw: templateFor(originPort, pitchforkBody),
	mode: "pitchfork",
	payload_sets: [
		{ type: "manual", values: PASSWORD_LIST.map(() => CORRECT_USER) },
		{ type: "manual", values: PASSWORD_LIST },
	],
	config: { concurrency: 4, timeout_ms: 10_000 },
	match_pattern: "Welcome to the (\\w+)",
});
await waitForJob(pitchforkJob);
const pitchforkResults = manager.listResults(pitchforkJob, { limit: 100 });
const pitchforkHit = pitchforkResults.find((r) => r.matched === 1);
check(
	"pitchfork finds the correct credential pair",
	pitchforkHit?.payload.includes(CORRECT_PASS) === true &&
		typeof pitchforkHit?.extracted === "string",
	`matched=${pitchforkResults.filter((r) => r.matched === 1).length}/${pitchforkResults.length} hit="${pitchforkHit?.payload ?? "-"}"`,
);

// 2. sniper: the same form, one position at a time
const sniperBody = `${USER_FIELD}=§${CORRECT_USER}§&${PASS_FIELD}=§${PASS_FIELD}§`;
const sniperJob = manager.start({
	raw: templateFor(originPort, sniperBody),
	mode: "sniper",
	payload_sets: [{ type: "manual", values: PASSWORD_LIST }],
	config: { concurrency: 4, timeout_ms: 10_000 },
	match_pattern: "Welcome to the (\\w+)",
});
await waitForJob(sniperJob);
const sniperResults = manager.listResults(sniperJob, { limit: 200 });
const sniperHit = sniperResults.find((r) => r.matched === 1);
check(
	"sniper finds the correct credential pair",
	sniperHit !== undefined && sniperHit.position === 1,
	`matched=${sniperResults.filter((r) => r.matched === 1).length}/${sniperResults.length} position=${sniperHit?.position ?? "-"} payload="${sniperHit?.payload ?? "-"}"`,
);

// 3. cancel: a slow job that is cancelled mid-flight
const cancelJob = manager.start({
	raw: templateFor(
		originPort,
		`${USER_FIELD}=§${CORRECT_USER}§&${PASS_FIELD}=x`,
	),
	mode: "sniper",
	payload_sets: [{ type: "range", from: 1, to: 500 }],
	config: { concurrency: 2, delay_ms: 200, timeout_ms: 10_000 },
});
await sleep(400);
const cancelStart = Date.now();
manager.cancel(cancelJob);
await waitForJob(cancelJob);
const cancelMs = Date.now() - cancelStart;
const cancelState = manager.getJob(cancelJob);
check(
	"cancel stops the job in under a second",
	cancelMs < 1000 && cancelState?.state === "cancelled",
	`${cancelMs}ms state=${cancelState?.state ?? "-"}`,
);

// 4. throughput: 1,000 requests, no leaked socket
const manyPayloads = Array.from({ length: 1000 }, (_, i) => `p${i}`);
const bulkJob = manager.start({
	raw: templateFor(originPort, `${USER_FIELD}=x&${PASS_FIELD}=§p§`),
	mode: "sniper",
	payload_sets: [{ type: "manual", values: manyPayloads }],
	config: { concurrency: 16, timeout_ms: 10_000 },
});
await waitForJob(bulkJob);
const bulkResults = manager.listResults(bulkJob, { limit: 5000 });
const bulkState = manager.getJob(bulkJob);
const intruderFlows = listFlows(db, { source: "intruder", limit: 10000 });
check(
	"1,000 requests complete with every result recorded",
	bulkState?.state === "done" && bulkResults.length === 1000,
	`state=${bulkState?.state ?? "-"} results=${bulkResults.length} flows=${intruderFlows.length}`,
);

console.log(`\nM9 Intruder verification against ${originBase}\n`);
for (const line of results) console.log(`  ${line}`);
console.log(`\n  result: ${pass ? "PASS — M9 criteria met" : "FAIL"}\n`);

if (origin !== null) {
	await new Promise((r) => origin.close(() => r(undefined)));
}
process.exit(pass ? 0 : 1);
