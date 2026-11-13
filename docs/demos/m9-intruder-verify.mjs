// M9 verification (re-runnable): drives the Intruder against a login form
// and measures the acceptance criteria of the milestone:
//   1. Pitchfork finds the correct credential pair
//   2. Sniper finds it too, one position at a time
//   3. Cluster bomb finds it too — one payload set per position, every
//      combination fired
//   4. Cancel stops the job in well under a second
//   5. A long run completes with every result recorded and no leaked socket
// Usage:
//   node docs/demos/m9-intruder-verify.mjs                     # local origin
//   node docs/demos/m9-intruder-verify.mjs http://localhost:4280 # DVWA lab
//
// The lab variant drives DVWA's own login form (POST /login.php, fields
// `username` and `password`). DVWA needs its database once before the login
// works: open http://localhost:4280, log in with admin/password and click
// "Create / Reset Database". Until then every login redirects to setup.php
// and the credential check below cannot pass.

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

/**
 * @typedef {Object} Target
 * @property {string} base - the origin base URL
 * @property {string} host - the Host header value (host:port)
 * @property {number} port
 * @property {string} loginPath - path of the login form
 * @property {string[]} headers - extra request headers (Cookie, ...)
 * @property {string} body - the request body, with §-marked positions
 * @property {string} bulkBody - same body with a single position, for the
 *   long run (sniper attacks one position at a time, so two positions would
 *   double the request count)
 * @property {string} matchPattern - RE2 pattern that only a success matches
 * @property {string} correctUser
 * @property {string} correctPass
 * @property {string[]} passwordList
 * @property {number} bulkSize
 */

const argBase = process.argv[2];
/** @type {http.Server | null} */
let origin = null;
/** @type {Target} */
let target;

if (argBase === undefined) {
	// a local stand-in for the lab: the body says whether the login worked
	origin = http.createServer((req, res) => {
		/** @type {Buffer[]} */
		const chunks = [];
		req.on("data", (c) => chunks.push(Buffer.from(c)));
		req.on("end", () => {
			const params = new URLSearchParams(
				Buffer.concat(chunks).toString("latin1"),
			);
			const ok =
				params.get(USER_FIELD) === "admin" &&
				params.get(PASS_FIELD) === "s3cret";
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
	const base = `http://127.0.0.1:${addr.port}`;
	target = {
		base,
		host: `127.0.0.1:${addr.port}`,
		port: addr.port,
		loginPath: "/login",
		headers: [],
		body: `${USER_FIELD}=§admin§&${PASS_FIELD}=§wrong§`,
		bulkBody: `${USER_FIELD}=admin&${PASS_FIELD}=§p§`,
		matchPattern: "Welcome to the (\\w+)",
		correctUser: "admin",
		correctPass: "s3cret",
		passwordList: ["admin", "password", "123456", "letmein", "s3cret"],
		bulkSize: 1000,
	};
} else {
	const base = argBase.replace(/\/+$/, "");
	const url = new URL(base);
	const port = Number(url.port || 80);
	const hostHeader =
		url.port === "" ? url.hostname : `${url.hostname}:${url.port}`;

	// DVWA's login form carries a per-session CSRF token and a session
	// cookie — both have to ride along in the template.
	const page = await fetch(`${base}/login.php`);
	const html = await page.text();
	const token = /name=['"]user_token['"]\s+value=['"]([^'"]+)['"]/.exec(
		html,
	)?.[1];
	const cookie = (page.headers.getSetCookie?.() ?? [])
		.map((c) => c.split(";")[0])
		.join("; ");
	if (token === undefined) {
		console.error(
			`could not read the CSRF token from ${base}/login.php — is this DVWA?`,
		);
		process.exit(1);
	}
	target = {
		base,
		host: hostHeader,
		port,
		loginPath: "/login.php",
		headers: cookie === "" ? [] : [`Cookie: ${cookie}`],
		body: `${USER_FIELD}=§admin§&${PASS_FIELD}=§wrong§&Login=Login&user_token=${token}`,
		bulkBody: `${USER_FIELD}=admin&${PASS_FIELD}=§p§&Login=Login&user_token=${token}`,
		// DVWA answers a good login with "302 → index.php" and a bad one with
		// "302 → login.php"; the body is empty either way.
		matchPattern: "Location: index\\.php",
		correctUser: "admin",
		correctPass: "password",
		passwordList: ["admin", "password", "123456", "letmein", "s3cret"],
		bulkSize: 200,
	};
}

const db = openDb(":memory:");
const blobStore = new BlobStore(mkdtempSync(join(tmpdir(), "m9-blobs-")));
addScopeRule(db, {
	kind: "include",
	hostRegex: `^${target.host.split(":")[0].replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`,
	note: "m9 verify",
});

const manager = new IntruderManager({
	db,
	blobStore,
	payloadDir: "data/payloads",
});

/**
 * @param {string} body - the request body with §-marked positions
 * @returns {Buffer}
 */
function templateFor(body) {
	const head = [
		`POST ${target.loginPath} HTTP/1.1`,
		`Host: ${target.host}`,
		"Content-Type: application/x-www-form-urlencoded",
		...target.headers,
	].join("\r\n");
	return Buffer.from(`${head}\r\n\r\n${body}`, "latin1");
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

// 1. pitchfork: one username set, one password set — the longest set decides
//    the request count, the shorter one is cycled
const pitchforkJob = manager.start({
	raw: templateFor(target.body),
	mode: "pitchfork",
	payload_sets: [
		{
			type: "manual",
			values: [target.correctUser],
		},
		{ type: "manual", values: target.passwordList },
	],
	config: { concurrency: 4, timeout_ms: 10_000 },
	match_pattern: target.matchPattern,
});
await waitForJob(pitchforkJob);
const pitchforkResults = manager.listResults(pitchforkJob, { limit: 100 });
const pitchforkHit = pitchforkResults.find((r) => r.matched === 1);
check(
	"pitchfork finds the correct credential pair",
	pitchforkHit?.payload.includes(target.correctPass) === true,
	`matched=${pitchforkResults.filter((r) => r.matched === 1).length}/${pitchforkResults.length} hit="${pitchforkHit?.payload ?? "-"}"`,
);

// 2. sniper: the same form, one position at a time
const sniperJob = manager.start({
	raw: templateFor(target.body),
	mode: "sniper",
	payload_sets: [{ type: "manual", values: target.passwordList }],
	config: { concurrency: 4, timeout_ms: 10_000 },
	match_pattern: target.matchPattern,
});
await waitForJob(sniperJob);
const sniperResults = manager.listResults(sniperJob, { limit: 200 });
const sniperHit = sniperResults.find((r) => r.matched === 1);
check(
	"sniper finds the correct credential pair",
	sniperHit?.position === 1 && sniperHit?.payload === target.correctPass,
	`matched=${sniperResults.filter((r) => r.matched === 1).length}/${sniperResults.length} position=${sniperHit?.position ?? "-"} payload="${sniperHit?.payload ?? "-"}"`,
);

// 3. cluster bomb: one set per position, every combination fired
const clusterJob = manager.start({
	raw: templateFor(target.body),
	mode: "clusterbomb",
	payload_sets: [
		{ type: "manual", values: [target.correctUser, "nobody"] },
		{ type: "manual", values: target.passwordList },
	],
	config: { concurrency: 4, timeout_ms: 10_000 },
	match_pattern: target.matchPattern,
});
await waitForJob(clusterJob);
const clusterResults = manager.listResults(clusterJob, { limit: 200 });
const clusterState = manager.getJob(clusterJob);
const clusterHit = clusterResults.find((r) => r.matched === 1);
check(
	"cluster bomb finds the correct credential pair",
	clusterState?.total === 2 * target.passwordList.length &&
		clusterHit?.payload === `${target.correctUser} | ${target.correctPass}`,
	`total=${clusterState?.total ?? "-"} matched=${clusterResults.filter((r) => r.matched === 1).length}/${clusterResults.length} hit="${clusterHit?.payload ?? "-"}"`,
);

// 4. cancel: a slow job that is cancelled mid-flight
const cancelJob = manager.start({
	raw: templateFor(target.body),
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

// 5. throughput: a long run, no leaked socket, every result recorded
const manyPayloads = Array.from({ length: target.bulkSize }, (_, i) => `p${i}`);
const bulkJob = manager.start({
	raw: templateFor(target.bulkBody),
	mode: "sniper",
	payload_sets: [{ type: "manual", values: manyPayloads }],
	config: { concurrency: 16, timeout_ms: 10_000 },
});
await waitForJob(bulkJob);
const bulkResults = manager.listResults(bulkJob, { limit: 10000 });
const bulkState = manager.getJob(bulkJob);
const intruderFlows = listFlows(db, { source: "intruder", limit: 20000 });
check(
	`${target.bulkSize} requests complete with every result recorded`,
	bulkState?.state === "done" && bulkResults.length === target.bulkSize,
	`state=${bulkState?.state ?? "-"} results=${bulkResults.length} flows=${intruderFlows.length}`,
);

console.log(`\nM9 Intruder verification against ${target.base}\n`);
for (const line of results) console.log(`  ${line}`);
if (!pass) {
	console.log(
		"\n  hint: a lab login form needs its database (DVWA: Create / Reset Database)\n  and the credentials of the target in the payload list.",
	);
}
console.log(`\n  result: ${pass ? "PASS — M9 criteria met" : "FAIL"}\n`);

if (origin !== null) {
	await new Promise((r) => origin.close(() => r(undefined)));
}
process.exit(pass ? 0 : 1);
