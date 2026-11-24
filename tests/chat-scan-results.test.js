import { describe, expect, it } from "vitest";
import { runGetScanFindings, runListScanJobs } from "../engine/chat/scans.js";
import {
	addScanFinding,
	createScanJob,
	openDb,
	updateScanJob,
} from "../engine/store/repo.js";

/**
 * Seeds one finished scan with two evidence-backed findings.
 * @param {import("better-sqlite3").Database} db
 * @returns {number}
 */
function seedScan(db) {
	const scanId = createScanJob(db, {
		flowId: null,
		scheme: "http",
		host: "localhost",
		port: 3000,
		method: "POST",
		target: "/doLogin",
		requestB64: Buffer.from(
			"POST /doLogin HTTP/1.1\r\n\r\n",
			"latin1",
		).toString("base64"),
		planHash: "a".repeat(64),
		checks: ["sqli-error"],
		points: [
			{ id: "body.uid", location: "body", name: "uid", original: "admin" },
		],
		config: { max_requests: 10 },
		total: 2,
	});
	updateScanJob(db, scanId, {
		state: "done",
		completed: 3,
		findingCount: 2,
		baselineStatus: 302,
		baselineLen: 0,
	});
	addScanFinding(db, {
		jobId: scanId,
		checkId: "sqli-error",
		severity: "high",
		title: "Database error, injected quote",
		point: "body.uid",
		payload: "'",
		evidence: `x${"e".repeat(1200)}`,
	});
	addScanFinding(db, {
		jobId: scanId,
		checkId: "xss-reflect",
		severity: "low",
		title: "Marker reflected",
		point: "body.uid",
		payload: "bcsx7\"'>",
	});
	return scanId;
}

describe("scanner result tools", () => {
	it("lists compact scan jobs without raw request bytes or point values", () => {
		const db = openDb(":memory:");
		const scanId = seedScan(db);
		const rows = JSON.parse(
			runListScanJobs({ db, blobStore: null }, { limit: 10 }),
		);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			id: scanId,
			state: "done",
			flow_id: null,
			target: "http://localhost:3000/doLogin",
			checks: ["sqli-error"],
			completed: 3,
			total: 2,
			finding_count: 2,
			baseline_status: 302,
		});
		expect(rows[0].points).toEqual([
			{ id: "body.uid", location: "body", name: "uid" },
		]);
		expect(JSON.stringify(rows)).not.toContain("request_b64");
		expect(JSON.stringify(rows)).not.toContain("admin");
	});

	it("filters jobs by exact host", () => {
		const db = openDb(":memory:");
		seedScan(db);
		const rows = JSON.parse(
			runListScanJobs({ db, blobStore: null }, { host: "other" }),
		);
		expect(rows).toHaveLength(0);
	});

	it("returns bounded evidence-backed findings and the exact total", () => {
		const db = openDb(":memory:");
		const scanId = seedScan(db);
		const out = JSON.parse(
			runGetScanFindings({ db, blobStore: null }, { scan_id: scanId }),
		);
		expect(out.scan_id).toBe(scanId);
		expect(out.state).toBe("done");
		expect(out.total_findings).toBe(2);
		expect(out.findings).toHaveLength(2);
		expect(out.findings[0]).toMatchObject({
			check_id: "sqli-error",
			severity: "high",
			point: "body.uid",
			flow_id: null,
		});
		expect(out.findings[0].evidence).toHaveLength(1024);
		expect(out.findings[0].evidence_truncated).toBe(true);
	});

	it("filters findings by severity", () => {
		const db = openDb(":memory:");
		const scanId = seedScan(db);
		const out = JSON.parse(
			runGetScanFindings(
				{ db, blobStore: null },
				{
					scan_id: scanId,
					severity: "high",
				},
			),
		);
		expect(out.total_findings).toBe(1);
		expect(out.findings.map((/** @type {any} */ f) => f.severity)).toEqual([
			"high",
		]);
	});

	it("answers with a JSON error for unknown scan jobs", () => {
		const db = openDb(":memory:");
		const out = JSON.parse(
			runGetScanFindings({ db, blobStore: null }, { scan_id: 999 }),
		);
		expect(out.error).toContain("no scan job 999");
	});
});
