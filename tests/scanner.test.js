import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createApiApp } from "../engine/api/rest.js";
import {
	addScopeRule,
	createFlow,
	listFlows,
	openDb,
} from "../engine/store/repo.js";
import {
	CHECKS,
	checkById,
	escapeHtml,
	excerpt,
	REDIRECT_MARKER_HOST,
	REFLECTION_MARKER,
} from "../engine/tools/scanner/checks.js";
import {
	ScannerError,
	ScannerManager,
} from "../engine/tools/scanner/manager.js";
import {
	buildPlan,
	extractInsertionPoints,
	hashPlan,
	renderProbe,
} from "../engine/tools/scanner/plan.js";

/** @type {Array<() => Promise<void>>} */
const cleanups = [];
afterEach(async () => {
	for (const c of cleanups.reverse()) await c();
	cleanups.length = 0;
});

/** @param {string} head @param {Buffer} body */
function response(head, body) {
	return Buffer.concat([
		Buffer.from(`${head}Content-Length: ${body.length}\r\n\r\n`, "latin1"),
		body,
	]);
}

/** @param {Buffer} body */
const ok = (body) => response("HTTP/1.1 200 OK\r\n", body);

/**
 * A deliberately vulnerable origin: one request carries all four sinks, and
 * each sink only reacts to *its* payload.
 * @returns {Promise<number>} port
 */
async function vulnerableOrigin() {
	const server = net.createServer((sock) => {
		sock.on("data", (d) => {
			const text = /** @type {Buffer} */ (d).toString("latin1");
			const line = text.split("\r\n")[0] ?? "";
			const query = line.includes("?") ? line.slice(line.indexOf("?") + 1) : "";
			const params = new URLSearchParams(query.split(" ")[0] ?? "");
			const url = params.get("url") ?? "";
			if (url.includes(REDIRECT_MARKER_HOST)) {
				sock.write(
					response(
						`HTTP/1.1 302 Found\r\nLocation: ${url}\r\n`,
						Buffer.alloc(0),
					),
				);
				return;
			}
			const parts = [`echo:${params.get("q") ?? ""}`];
			if ((params.get("id") ?? "").includes("'")) {
				parts.push("You have an error in your SQL syntax; check the manual");
			}
			if ((params.get("p") ?? "").includes("..")) {
				parts.push("root:x:0:0:root:/root:/bin/bash");
			}
			sock.write(ok(Buffer.from(parts.join("\n"), "latin1")));
		});
	});
	await new Promise((resolve) =>
		server.listen(0, "127.0.0.1", () => resolve(undefined)),
	);
	cleanups.push(
		() => new Promise((resolve) => server.close(() => resolve(undefined))),
	);
	return /** @type {import("node:net").AddressInfo} */ (server.address()).port;
}

/**
 * The captured request the scan is derived from: four sinks in one request.
 * @param {number} port
 * @returns {Buffer}
 */
function capturedRequest(port) {
	return Buffer.from(
		`GET /search?q=hello&id=1&url=/safe&p=readme.txt HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nReferer: http://127.0.0.1:${port}/home\r\n\r\n`,
		"latin1",
	);
}

/** @param {import("better-sqlite3").Database} db @param {number} port */
function seedFlow(db, port) {
	const raw = capturedRequest(port);
	return createFlow(db, {
		source: "proxy",
		scheme: "http",
		host: "127.0.0.1",
		port,
		method: "GET",
		target: "/search?q=hello&id=1&url=/safe&p=readme.txt",
		reqHead: raw,
	});
}

describe("scanner checks", () => {
	it("keeps payloads that cannot re-frame a request", () => {
		for (const check of CHECKS) {
			expect(check.payloads.length).toBeGreaterThan(0);
			for (const payload of check.payloads) {
				// no separator, no fragment, no whitespace: splicing one into a
				// query string or a form body cannot add or split a parameter
				expect(payload).toMatch(/^[^\s&=#]+$/);
			}
		}
	});

	it("flags an unescaped reflection as high and an escaped one as low", () => {
		const check = checkById("xss-reflect");
		const unescaped = check.detect({
			payload: REFLECTION_MARKER,
			status: 200,
			head: Buffer.from("HTTP/1.1 200 OK\r\n", "latin1"),
			body: Buffer.from(`<p>${REFLECTION_MARKER}</p>`, "latin1"),
			baseline: null,
		});
		expect(unescaped?.severity).toBe("high");
		expect(unescaped?.evidence).toContain("bcsx7");

		const escaped = check.detect({
			payload: REFLECTION_MARKER,
			status: 200,
			head: Buffer.from("HTTP/1.1 200 OK\r\n", "latin1"),
			body: Buffer.from(`<p>${escapeHtml(REFLECTION_MARKER)}</p>`, "latin1"),
			baseline: null,
		});
		expect(escaped?.severity).toBe("low");

		const absent = check.detect({
			payload: REFLECTION_MARKER,
			status: 200,
			head: Buffer.from("HTTP/1.1 200 OK\r\n", "latin1"),
			body: Buffer.from("<p>nothing here</p>", "latin1"),
			baseline: null,
		});
		expect(absent).toBeNull();
	});

	it("does not call a pre-existing database error an injection", () => {
		const check = checkById("sqli-error");
		const errorBody = Buffer.from(
			"You have an error in your SQL syntax",
			"latin1",
		);
		const found = check.detect({
			payload: "'",
			status: 500,
			head: Buffer.from("HTTP/1.1 500 OK\r\n", "latin1"),
			body: errorBody,
			baseline: null,
		});
		expect(found?.severity).toBe("high");
		const sameAsBaseline = check.detect({
			payload: "'",
			status: 500,
			head: Buffer.from("HTTP/1.1 500 OK\r\n", "latin1"),
			body: errorBody,
			baseline: {
				status: 500,
				head: Buffer.from("HTTP/1.1 500 OK\r\n", "latin1"),
				body: errorBody,
			},
		});
		expect(sameAsBaseline).toBeNull();
	});

	it("only calls a redirect open when the Location carries the marker", () => {
		const check = checkById("open-redirect");
		const payload = check.payloads[0] ?? "";
		const open = check.detect({
			payload,
			status: 302,
			head: Buffer.from(
				`HTTP/1.1 302 Found\r\nLocation: ${payload}\r\n`,
				"latin1",
			),
			body: Buffer.alloc(0),
			baseline: null,
		});
		expect(open?.severity).toBe("medium");
		const internal = check.detect({
			payload,
			status: 302,
			head: Buffer.from("HTTP/1.1 302 Found\r\nLocation: /login\r\n", "latin1"),
			body: Buffer.alloc(0),
			baseline: null,
		});
		expect(internal).toBeNull();
	});

	it("reads a traversal from the file content, not from a status", () => {
		const check = checkById("path-traversal");
		const hit = check.detect({
			payload: "../../../../etc/passwd",
			status: 200,
			head: Buffer.from("HTTP/1.1 200 OK\r\n", "latin1"),
			body: Buffer.from("root:x:0:0:root:/root:/bin/bash\n", "latin1"),
			baseline: null,
		});
		expect(hit?.severity).toBe("high");
		const miss = check.detect({
			payload: "../../../../etc/passwd",
			status: 200,
			head: Buffer.from("HTTP/1.1 200 OK\r\n", "latin1"),
			body: Buffer.from("file not found", "latin1"),
			baseline: null,
		});
		expect(miss).toBeNull();
	});

	it("makes control characters visible in evidence", () => {
		const text = `before\u0000\u001b[31mafter`;
		const out = excerpt(text, 6, 20);
		expect(out).not.toContain("\u001b");
		expect(out).toContain(".");
	});
});

describe("scanner plan", () => {
	it("finds query, header and body insertion points by byte range", () => {
		const raw = Buffer.from(
			"POST /login?next=%2Fhome HTTP/1.1\r\nHost: lab\r\nReferer: http://lab/a\r\nContent-Type: application/x-www-form-urlencoded\r\n\r\nuser=alice&pass=s3cret",
			"latin1",
		);
		const points = extractInsertionPoints(raw);
		expect(points.map((p) => p.id)).toEqual([
			"query.next",
			"header.referer",
			"body.user",
			"body.pass",
		]);
		const rendered = renderProbe(raw, points[2] ?? points[0], "M").toString(
			"latin1",
		);
		expect(rendered).toContain("user=M&pass=s3cret");
	});

	it("finds JSON string values and keeps the body framed", () => {
		const body = '{"email":"a@b.c","nested":{"name":"nope"}}';
		const raw = Buffer.from(
			`POST /api HTTP/1.1\r\nHost: lab\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
			"latin1",
		);
		const points = extractInsertionPoints(raw);
		expect(points.map((p) => p.id)).toEqual(["json.email", "json.name"]);
		const probe = renderProbe(raw, points[0] ?? points[1], "PAYLOAD").toString(
			"latin1",
		);
		// the body is spliced exactly and the Content-Length follows it
		expect(probe).toContain('{"email":"PAYLOAD","nested":{"name":"nope"}}');
		expect(probe).not.toContain(`Content-Length: ${Buffer.byteLength(body)}`);
		expect(probe).toContain(
			`Content-Length: ${Buffer.byteLength(body) + ("PAYLOAD".length - "a@b.c".length)}`,
		);
	});

	it("deduplicates repeated parameter names", () => {
		const raw = Buffer.from(
			"GET /x?id=1&id=2 HTTP/1.1\r\nHost: lab\r\n\r\n",
			"latin1",
		);
		expect(extractInsertionPoints(raw).map((p) => p.id)).toEqual([
			"query.id",
			"query.id#2",
		]);
	});

	it("hashes the plan so a changed step is a different plan", () => {
		const raw = Buffer.from(
			"GET /x?a=1 HTTP/1.1\r\nHost: lab\r\n\r\n",
			"latin1",
		);
		const points = extractInsertionPoints(raw);
		const target = {
			scheme: /** @type {const} */ ("http"),
			host: "lab",
			port: 80,
			method: "GET",
			target: "/x?a=1",
		};
		const one = buildPlan({
			raw,
			points,
			checks: [checkById("xss-reflect")],
			target,
		});
		const two = buildPlan({
			raw,
			points,
			checks: [checkById("xss-reflect")],
			target,
		});
		expect(one.hash).toBe(two.hash);
		expect(one.total).toBe(1);
		const other = buildPlan({
			raw,
			points,
			checks: [checkById("sqli-error")],
			target,
		});
		expect(other.hash).not.toBe(one.hash);
		expect(hashPlan({ ...one })).toBe(one.hash);
	});
});

describe("scanner manager (M-backlog)", () => {
	it("plans before sending anything", async () => {
		const port = await vulnerableOrigin();
		const db = openDb(":memory:");
		const scan = new ScannerManager({ db });
		const flowId = seedFlow(db, port);
		const { plan } = scan.planScan({ flowId });
		// 5 points (4 query values + Referer) x 6 payloads; nothing was sent
		expect(plan.points.map((p) => p.id)).toEqual([
			"query.q",
			"query.id",
			"query.url",
			"query.p",
			"header.referer",
		]);
		expect(plan.total).toBe(30);
		expect(plan.baseline).toBe(1);
		expect(plan.checks).toEqual([
			"xss-reflect",
			"sqli-error",
			"open-redirect",
			"path-traversal",
		]);
		expect(listFlows(db)).toHaveLength(1); // only the captured flow
	});

	it("refuses a scan that was not confirmed, and shows the plan", async () => {
		const port = await vulnerableOrigin();
		const db = openDb(":memory:");
		addScopeRule(db, { kind: "include", hostRegex: ".*" });
		const scan = new ScannerManager({ db });
		const flowId = seedFlow(db, port);
		/** @type {unknown} */
		let thrown = null;
		try {
			scan.start({ flowId });
		} catch (err) {
			thrown = err;
		}
		expect(thrown).toBeInstanceOf(ScannerError);
		expect(/** @type {ScannerError} */ (thrown).code).toBe(
			"confirmation-required",
		);
		expect(
			/** @type {{ plan?: { hash: string } }} */ (thrown).plan?.hash,
		).toHaveLength(64);
		// nothing was sent, no job was created
		expect(listFlows(db)).toHaveLength(1);
		expect(scan.listJobs()).toHaveLength(0);
	});

	it("refuses a plan that does not fit the budget, naming the count", async () => {
		const port = await vulnerableOrigin();
		const db = openDb(":memory:");
		addScopeRule(db, { kind: "include", hostRegex: ".*" });
		const scan = new ScannerManager({ db });
		const flowId = seedFlow(db, port);
		/** @type {unknown} */
		let thrown = null;
		try {
			scan.start({ flowId, maxRequests: 5, confirmHash: "x" });
		} catch (err) {
			thrown = err;
		}
		expect(/** @type {ScannerError} */ (thrown).code).toBe("budget-exceeded");
		expect(/** @type {Error} */ (thrown).message).toContain("31 requests");
	});

	it("refuses an out-of-scope target even with a confirmed plan", async () => {
		const port = await vulnerableOrigin();
		const db = openDb(":memory:");
		const scan = new ScannerManager({ db });
		const flowId = seedFlow(db, port);
		const { plan } = scan.planScan({ flowId });
		/** @type {unknown} */
		let thrown = null;
		try {
			scan.start({ flowId, confirmHash: plan.hash });
		} catch (err) {
			thrown = err;
		}
		expect(/** @type {ScannerError} */ (thrown).code).toBe("out-of-scope");
	});

	it("finds all four classes and records every probe as a flow", async () => {
		const port = await vulnerableOrigin();
		const db = openDb(":memory:");
		addScopeRule(db, { kind: "include", hostRegex: ".*" });
		const scan = new ScannerManager({ db });
		const flowId = seedFlow(db, port);
		const { plan } = scan.planScan({ flowId });
		const scanId = scan.start({
			flowId,
			confirmHash: plan.hash,
			config: { concurrency: 4, timeout_ms: 10_000 },
		});
		await scan.wait(scanId);

		const job = scan.getJob(scanId);
		expect(job?.state).toBe("done");
		expect(job?.total).toBe(30);
		expect(job?.completed).toBe(30);
		expect(job?.plan_hash).toBe(plan.hash);
		expect(job?.baseline_status).toBe(200);

		const findings = scan.listFindings(scanId);
		const byCheck = new Map(findings.map((f) => [f.check_id, f]));
		expect([...byCheck.keys()].sort()).toEqual([
			"open-redirect",
			"path-traversal",
			"sqli-error",
			"xss-reflect",
		]);
		// 1 reflection + 2 quote payloads + 1 redirect + 2 traversal payloads
		expect(findings).toHaveLength(6);
		expect(byCheck.get("xss-reflect")?.severity).toBe("high");
		expect(byCheck.get("open-redirect")?.severity).toBe("medium");
		expect(byCheck.get("open-redirect")?.evidence).toContain(
			REDIRECT_MARKER_HOST,
		);
		expect(byCheck.get("path-traversal")?.evidence).toContain("root:x:0:0");
		expect(byCheck.get("sqli-error")?.flow_id).not.toBeNull();

		// every probe is a flow (30 probes + 1 baseline), the captured one aside
		const scannerFlows = listFlows(db, { source: "scanner", limit: 100 });
		expect(scannerFlows).toHaveLength(31);
		// the audit entry carries the confirmed plan hash
		const audit =
			/** @type {{ action: string, confirmed_hash: string | null }[]} */ (
				db
					.prepare(
						"SELECT action, confirmed_hash FROM audit_log WHERE action = 'scanner-start'",
					)
					.all()
			);
		expect(audit[0]?.confirmed_hash).toBe(plan.hash);
	});

	it("cancels a running scan quickly", async () => {
		const port = await vulnerableOrigin();
		const db = openDb(":memory:");
		addScopeRule(db, { kind: "include", hostRegex: ".*" });
		const scan = new ScannerManager({ db });
		const flowId = seedFlow(db, port);
		const { plan } = scan.planScan({ flowId });
		const scanId = scan.start({
			flowId,
			confirmHash: plan.hash,
			config: { delay_ms: 200, timeout_ms: 10_000 },
		});
		const started = Date.now();
		scan.cancel(scanId);
		await scan.wait(scanId);
		expect(Date.now() - started).toBeLessThan(1000);
		expect(scan.getJob(scanId)?.state).toBe("cancelled");
	});

	it("plans, refuses an unconfirmed start, then runs with the hash (REST)", async () => {
		const port = await vulnerableOrigin();
		const db = openDb(":memory:");
		addScopeRule(db, { kind: "include", hostRegex: ".*" });
		const flowId = seedFlow(db, port);
		const app = createApiApp({ db });
		await app.ready();

		const planned = await app.inject({
			method: "POST",
			url: "/v1/scanner/plan",
			payload: { flow_id: flowId },
		});
		expect(planned.statusCode).toBe(200);
		const plan = planned.json().plan;
		expect(plan.total).toBe(30);
		expect(plan.points).toHaveLength(5);
		expect(plan.hash).toHaveLength(64);
		// the plan answers "what would run", not "here are the bytes"
		expect(planned.body).not.toContain("request_b64");

		const refused = await app.inject({
			method: "POST",
			url: "/v1/scanner/scans",
			payload: { flow_id: flowId },
		});
		expect(refused.statusCode).toBe(409);
		expect(refused.json().error).toBe("confirmation-required");
		expect(refused.json().plan.hash).toBe(plan.hash);

		const overBudget = await app.inject({
			method: "POST",
			url: "/v1/scanner/scans",
			payload: { flow_id: flowId, confirm_hash: plan.hash, max_requests: 10 },
		});
		expect(overBudget.statusCode).toBe(422);
		expect(overBudget.json().error).toBe("budget-exceeded");

		const unknownCheck = await app.inject({
			method: "POST",
			url: "/v1/scanner/plan",
			payload: { flow_id: flowId, checks: ["not-a-check"] },
		});
		expect(unknownCheck.statusCode).toBe(400);

		const started = await app.inject({
			method: "POST",
			url: "/v1/scanner/scans",
			payload: {
				flow_id: flowId,
				confirm_hash: plan.hash,
				config: { concurrency: 4 },
			},
		});
		expect(started.statusCode).toBe(201);
		const scanId = started.json().scan.id;
		expect(started.json().scan.checks).toEqual([
			"xss-reflect",
			"sqli-error",
			"open-redirect",
			"path-traversal",
		]);

		let state = "running";
		for (let i = 0; i < 300 && state === "running"; i++) {
			const one = await app.inject({
				method: "GET",
				url: `/v1/scanner/scans/${scanId}`,
			});
			state = one.json().scan.state;
			if (state === "running") await new Promise((r) => setTimeout(r, 20));
		}
		expect(state).toBe("done");

		const findings = await app.inject({
			method: "GET",
			url: `/v1/scanner/scans/${scanId}/findings?severity=high`,
		});
		// high = 1 reflection + 2 quote + 2 traversal (the medium redirect is filtered out)
		expect(findings.json().total).toBe(5);
		const highFindings = /** @type {{ severity: string }[]} */ (
			findings.json().findings
		);
		expect(highFindings.every((f) => f.severity === "high")).toBe(true);

		const list = await app.inject({ method: "GET", url: "/v1/scanner/scans" });
		expect(list.json().scans).toHaveLength(1);
		expect(list.json().scans[0].finding_count).toBe(6);
		await app.close();
	});

	it("records nothing twice when the same plan runs again", async () => {
		const port = await vulnerableOrigin();
		const db = openDb(":memory:");
		addScopeRule(db, { kind: "include", hostRegex: ".*" });
		const scan = new ScannerManager({ db });
		const flowId = seedFlow(db, port);
		const { plan } = scan.planScan({ flowId });
		const first = scan.start({ flowId, confirmHash: plan.hash });
		await scan.wait(first);
		const second = scan.start({ flowId, confirmHash: plan.hash });
		await scan.wait(second);
		expect(scan.listFindings(first)).toHaveLength(6);
		expect(scan.listFindings(second)).toHaveLength(6);
		expect(scan.listFindings(second).every((f) => f.job_id === second)).toBe(
			true,
		);
	});
});
