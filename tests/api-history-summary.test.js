import { describe, expect, it } from "vitest";
import {
	createFlow,
	finishFlow,
	openDb,
	recordFlowText,
} from "../engine/store/repo.js";
import { createApiTestApp } from "./helpers/api.js";

function app() {
	const db = openDb(":memory:");
	return { db, a: createApiTestApp({ db }) };
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {number} tsMs
 */
function seedFlow(db, tsMs) {
	const id = createFlow(db, {
		source: "proxy",
		scheme: "http",
		host: "summary.local",
		port: 80,
		method: "GET",
		target: `/page/${tsMs}`,
		tsMs,
		reqHead: Buffer.from("GET / HTTP/1.1\r\nHost: summary.local\r\n\r\n"),
	});
	finishFlow(db, id, {
		status: 200,
		resHead: Buffer.from("HTTP/1.1 200 OK\r\nContent-Length: 6\r\n\r\n"),
		resBody: {
			inline: Buffer.from("marker"),
			ref: null,
			len: 6,
			seen: null,
			truncated: 0,
		},
	});
	recordFlowText(db, id, {
		host: "summary.local",
		target: `/page/${tsMs}`,
		resBody: `marker-${tsMs}`,
	});
	return id;
}

describe("History summary queries", () => {
	it("returns bounded scalar rows without wire or annotation columns", async () => {
		const { db, a } = app();
		seedFlow(db, 2);
		const res = await a.inject({ method: "GET", url: "/v1/flows?limit=10" });
		expect(res.statusCode).toBe(200);
		const body = res.json();
		expect(body.total).toBe(1);
		expect(body.flows).toHaveLength(1);
		expect(body.flows[0]).toMatchObject({
			host: "summary.local",
			target: "/page/2",
			status: 200,
			res_body_len: 6,
		});
		for (const column of [
			"req_head",
			"req_body",
			"req_body_ref",
			"res_head",
			"res_body",
			"res_body_ref",
			"tls_info",
			"tags",
			"notes",
			"exchange_id",
		]) {
			expect(body.flows[0][column]).toBeUndefined();
		}
		db.close();
	});

	it("paginates by stable keyset and reports the full matching total", async () => {
		const { db, a } = app();
		for (let i = 1; i <= 5; i++) seedFlow(db, 1_000 + i);
		const first = await (
			await a.inject({ method: "GET", url: "/v1/flows?limit=2" })
		).json();
		expect(first.total).toBe(5);
		expect(
			first.flows.map((/** @type {{ id: number }} */ f) => f.id),
		).toHaveLength(2);
		const cursor = /** @type {{ ts_ms: number, id: number }} */ (
			first.flows.at(-1)
		);
		const second = await (
			await a.inject({
				method: "GET",
				url: `/v1/flows?limit=2&before_ts=${cursor.ts_ms}&before_id=${cursor.id}`,
			})
		).json();
		expect(second.total).toBe(5);
		const firstIds = first.flows.map((/** @type {{ id: number }} */ f) => f.id);
		const secondIds = second.flows.map(
			(/** @type {{ id: number }} */ f) => f.id,
		);
		expect(
			firstIds.some((/** @type {number} */ id) => secondIds.includes(id)),
		).toBe(false);
		expect(secondIds).toHaveLength(2);
		const nextCursor = /** @type {{ ts_ms: number, id: number }} */ (
			second.flows.at(-1)
		);
		const last = await (
			await a.inject({
				method: "GET",
				url: `/v1/flows?limit=2&before_ts=${nextCursor.ts_ms}&before_id=${nextCursor.id}`,
			})
		).json();
		expect(last.flows).toHaveLength(1);
		db.close();
	});

	it("counts full-text matches independently of the result page", async () => {
		const { db, a } = app();
		for (let i = 1; i <= 3; i++) seedFlow(db, i);
		const res = await a.inject({
			method: "GET",
			url: "/v1/flows?q=marker&limit=1",
		});
		const body = res.json();
		expect(body.flows).toHaveLength(1);
		expect(body.total).toBe(3);
		db.close();
	});
});
