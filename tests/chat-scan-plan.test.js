import { describe, expect, it } from "vitest";
import { runGetScanPlan } from "../engine/chat/scan.js";
import { createFlow, finishFlow, openDb } from "../engine/store/repo.js";

/**
 * Seeds a complete urlencoded POST baseline with two body parameters.
 * @param {import("better-sqlite3").Database} db
 * @param {{ target?: string, body?: Buffer, reqHead?: Buffer }} [opts]
 * @returns {number}
 */
function seedPostFlow(db, opts = {}) {
	const target = opts.target ?? "/doLogin";
	const body = opts.body ?? Buffer.from("uid=admin&passw=wrong", "latin1");
	const reqHead =
		opts.reqHead ??
		Buffer.from(
			`POST ${target} HTTP/1.1\r\nHost: localhost:3000\r\nContent-Type: application/x-www-form-urlencoded\r\n\r\n`,
			"latin1",
		);
	const id = createFlow(db, {
		source: "proxy",
		scheme: "http",
		host: "localhost",
		port: 3000,
		method: "POST",
		target,
		reqHead,
		reqBody: {
			inline: body,
			ref: null,
			len: body.length,
			seen: null,
			truncated: 0,
		},
		inScope: true,
	});
	finishFlow(db, id, {
		status: 302,
		resHead: Buffer.from(
			"HTTP/1.1 302 Found\r\nLocation: /index.jsp\r\n\r\n",
			"latin1",
		),
		resBody: { inline: null, ref: null, len: 0, seen: null, truncated: 0 },
		resContentType: null,
	});
	return id;
}

describe("get_scan_plan executor", () => {
	it("plans evidence-based probes without sending or exposing raw bytes", () => {
		const db = openDb(":memory:");
		const id = seedPostFlow(db);
		const out = JSON.parse(
			runGetScanPlan({ db, blobStore: null }, { flow_id: id }),
		);
		expect(out.error).toBeUndefined();
		expect(out.flow_id).toBe(id);
		expect(out.target).toMatchObject({
			scheme: "http",
			host: "localhost",
			port: 3000,
			method: "POST",
			target: "/doLogin",
		});
		expect(out.checks).toEqual([
			"xss-reflect",
			"sqli-error",
			"open-redirect",
			"path-traversal",
		]);
		expect(out.points.map((/** @type {any} */ p) => p.id)).toEqual([
			"body.uid",
			"body.passw",
		]);
		expect(out.total).toBeGreaterThan(0);
		expect(out.baseline_requests).toBe(1);
		expect(out.hash).toMatch(/^[0-9a-f]{64}$/);
		expect(out.next_hint).toContain("send_request");
		// Planning is context, not a wire dump: raw request bytes never appear.
		expect(JSON.stringify(out)).not.toContain("POST /doLogin HTTP/1.1");
	});

	it("respects selected checks and insertion points", () => {
		const db = openDb(":memory:");
		const id = seedPostFlow(db);
		const out = JSON.parse(
			runGetScanPlan(
				{ db, blobStore: null },
				{
					flow_id: id,
					checks: ["sqli-error"],
					points: ["body.uid"],
				},
			),
		);
		expect(out.checks).toEqual(["sqli-error"]);
		expect(out.points.map((/** @type {any} */ p) => p.id)).toEqual([
			"body.uid",
		]);
		expect(
			out.steps.every(
				(/** @type {any} */ step) =>
					step.check_id === "sqli-error" && step.point_id === "body.uid",
			),
		).toBe(true);
	});

	it("returns a JSON error when the request has no insertion points", () => {
		const db = openDb(":memory:");
		const id = seedPostFlow(db, {
			target: "/health",
			body: Buffer.alloc(0),
			reqHead: Buffer.from(
				"GET /health HTTP/1.1\r\nHost: localhost:3000\r\n\r\n",
				"latin1",
			),
		});
		const out = JSON.parse(
			runGetScanPlan({ db, blobStore: null }, { flow_id: id }),
		);
		expect(out.error).toBe("no-points");
		expect(out.message).toContain("no insertion points");
	});
});
