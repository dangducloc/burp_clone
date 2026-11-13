// Active scanner verification (post-MVP backlog, re-runnable).
//
// Spins a deliberately vulnerable origin, records one captured request against
// it, and drives the scanner through its whole contract:
//
//   1. the plan is built without sending anything
//   2. an unconfirmed start is refused, and the refusal carries the plan
//   3. a plan over budget is refused, naming the request count
//   4. a confirmed scan finds one hit per check class and records every probe
//      as a flow (source = scanner) with the plan hash in the audit log
//
// Usage:
//   node docs/demos/scanner-verify.mjs                 # local vulnerable origin
//   node docs/demos/scanner-verify.mjs http://localhost:3000   # a real lab
//
// The lab variant records one real GET and reports what it found; it makes no
// assertion, because a lab is not supposed to be vulnerable in a specific way
// (Juice Shop, for instance, answers JSON, so a reflection is not expected).

import { createServer } from "node:http";
import {
	addScopeRule,
	createFlow,
	finishFlow,
	listFlows,
	openDb,
	recordResponseHead,
} from "../../engine/store/repo.js";
import { REDIRECT_MARKER_HOST } from "../../engine/tools/scanner/checks.js";
import { ScannerManager } from "../../engine/tools/scanner/manager.js";

const argBase = process.argv[2];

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
 * The vulnerable origin: reflection, a SQL error, an open redirect and a
 * traversal read — each reacting only to its own payload, so one request can
 * demonstrate all four checks.
 * @param {number} port
 */
function requestBody(port) {
	return `GET /search?q=hello&id=1&url=/safe&p=readme.txt HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nReferer: http://127.0.0.1:${port}/home\r\n\r\n`;
}

/** @type {import("node:http").Server | null} */
let origin = null;
/** @type {import("better-sqlite3").Database} */
let db;
/** @type {number} */
let flowId;

if (argBase === undefined) {
	origin = createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		const target = url.searchParams.get("url") ?? "";
		if (target.includes(REDIRECT_MARKER_HOST)) {
			res.writeHead(302, { Location: target });
			res.end();
			return;
		}
		const parts = [`echo:${url.searchParams.get("q") ?? ""}`];
		if ((url.searchParams.get("id") ?? "").includes("'")) {
			parts.push("You have an error in your SQL syntax; check the manual");
		}
		if ((url.searchParams.get("p") ?? "").includes("..")) {
			parts.push("root:x:0:0:root:/root:/bin/bash");
		}
		res.writeHead(200, { "content-type": "text/html" });
		res.end(parts.join("\n"));
	});
	await new Promise((r) => origin?.listen(0, "127.0.0.1", () => r(undefined)));
	const address = /** @type {import("node:net").AddressInfo} */ (
		origin.address()
	);
	db = openDb(":memory:");
	addScopeRule(db, { kind: "include", hostRegex: ".*" });
	const raw = Buffer.from(requestBody(address.port), "latin1");
	flowId = createFlow(db, {
		source: "proxy",
		scheme: "http",
		host: "127.0.0.1",
		port: address.port,
		method: "GET",
		target: "/search?q=hello&id=1&url=/safe&p=readme.txt",
		reqHead: raw,
	});
	console.log(`vulnerable origin on 127.0.0.1:${address.port}\n`);
} else {
	// lab mode: one real request, recorded like the proxy would record it
	const url = new URL("/rest/products/search?q=apple", argBase);
	db = openDb(":memory:");
	addScopeRule(db, { kind: "include", hostRegex: ".*" });
	const res = await fetch(url);
	const body = await res.text();
	const raw = Buffer.from(
		`GET ${url.pathname}${url.search} HTTP/1.1\r\nHost: ${url.host}\r\nUser-Agent: bc-scanner-demo\r\n\r\n`,
		"latin1",
	);
	flowId = createFlow(db, {
		source: "proxy",
		scheme: url.protocol === "https:" ? "https" : "http",
		host: url.hostname,
		port: Number(url.port || (url.protocol === "https:" ? 443 : 80)),
		method: "GET",
		target: `${url.pathname}${url.search}`,
		reqHead: raw,
	});
	recordResponseHead(db, flowId, {
		status: res.status,
		resHead: Buffer.from(
			`HTTP/1.1 ${res.status} OK\r\nContent-Type: ${res.headers.get("content-type") ?? "text/html"}\r\n\r\n`,
			"latin1",
		),
	});
	finishFlow(db, flowId, {
		state: "complete",
		status: res.status,
		durationMs: 1,
	});
	void body;
	console.log(`captured ${url.href}\n`);
}

const scan = new ScannerManager({ db });

// 1. planning sends nothing
const { plan } = scan.planScan({ flowId });
check(
	"plan is built without sending anything",
	plan.total > 0 && listFlows(db).length === 1,
	`${plan.total} probes over ${plan.points.length} points (${plan.points.map((p) => p.id).join(", ")}), flows=${listFlows(db).length}`,
);
check(
	"plan covers every check",
	plan.checks.length === 4,
	plan.checks.join(", "),
);

// 2. an unconfirmed start is refused, and says what would run
/** @type {unknown} */
let refused = null;
try {
	scan.start({ flowId });
} catch (err) {
	refused = err;
}
check(
	"an unconfirmed start is refused, with the plan attached",
	/** @type {{ code?: string, plan?: { hash: string } }} */ (refused)?.code ===
		"confirmation-required" &&
		/** @type {{ plan?: { hash: string } }} */ (refused)?.plan?.hash ===
			plan.hash,
	`code=${/** @type {{ code?: string }} */ (refused)?.code ?? "-"} flows=${listFlows(db).length}`,
);

// 3. a plan over budget is refused, naming the count
/** @type {unknown} */
let overBudget = null;
try {
	scan.start({ flowId, maxRequests: 5, confirmHash: plan.hash });
} catch (err) {
	overBudget = err;
}
check(
	"a plan over budget is refused, naming the count",
	/** @type {{ code?: string, message?: string }} */ (overBudget)?.code ===
		"budget-exceeded" &&
		/** @type {{ message?: string }} */ (overBudget?.message ?? "").includes(
			`${plan.total + plan.baseline} requests`,
		),
	`code=${/** @type {{ code?: string }} */ (overBudget)?.code ?? "-"}`,
);

// 4. the confirmed scan runs and finds one hit per class
const scanId = scan.start({
	flowId,
	confirmHash: plan.hash,
	config: { concurrency: 4, timeout_ms: 10_000 },
});
await scan.wait(scanId);
const job = scan.getJob(scanId);
const findings = scan.listFindings(scanId);
const byCheck = new Map(findings.map((f) => [f.check_id, f]));
check(
	"the scan ran to completion",
	job?.state === "done" && job.completed === plan.total,
	`state=${job?.state} completed=${job?.completed}/${job?.total}`,
);
check(
	"every check class produced a hit",
	["xss-reflect", "sqli-error", "open-redirect", "path-traversal"].every((id) =>
		byCheck.has(id),
	),
	findings
		.map((f) => `${f.check_id}=${f.severity}`)
		.sort()
		.join(", "),
);
check(
	"every probe is a recorded flow",
	listFlows(db, { source: "scanner", limit: 100 }).length ===
		plan.total + plan.baseline,
	`flows=${listFlows(db, { source: "scanner", limit: 100 }).length}`,
);
const audit = /** @type {{ confirmed_hash: string | null }[]} */ (
	db
		.prepare(
			"SELECT confirmed_hash FROM audit_log WHERE action = 'scanner-start'",
		)
		.all()
);
check(
	"the audit log carries the confirmed plan hash",
	audit.length === 1 && audit[0]?.confirmed_hash === plan.hash,
	`entries=${audit.length}`,
);
check(
	"evidence is an excerpt, not a body dump",
	findings.every((f) => f.evidence.length > 0 && f.evidence.length < 400),
	`max evidence ${Math.max(0, ...findings.map((f) => f.evidence.length))} chars`,
);
if (argBase !== undefined) {
	// a lab is reported, not judged
	check(
		"lab scan reported (no assertion)",
		true,
		`${findings.length} findings`,
	);
}

console.log(
	`scanner verification — ${plan.target.host}:${plan.target.port}${plan.target.target}\n`,
);
for (const [name, ok, detail] of results) {
	console.log(`  ${ok ? "PASS" : "FAIL"}  ${name.padEnd(52)} ${detail}`);
}
if (argBase === undefined) {
	console.log(`\n  result: ${pass ? "PASS — scanner criteria met" : "FAIL"}\n`);
}
for (const finding of findings) {
	console.log(
		`  ${finding.severity.padEnd(6)} ${finding.check_id.padEnd(16)} ${finding.point}  payload=${finding.payload}`,
	);
}
console.log("");
origin?.close();
process.exit(pass ? 0 : 1);
