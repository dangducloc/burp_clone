import { afterEach, describe, expect, it } from "vitest";
import { createFlow, finishFlow, openDb } from "../engine/store/repo.js";
import { compareMessages, splitLines } from "../engine/tools/comparer.js";
import { createApiTestApp } from "./helpers/api.js";

/** @type {Array<() => Promise<void>>} */
const cleanups = [];
afterEach(async () => {
	for (const c of cleanups.reverse()) await c();
	cleanups.length = 0;
});

/**
 * Records a finished flow with a fixed response.
 * @param {import("better-sqlite3").Database} db
 * @param {{ host?: string, target?: string, status?: number, resHead?: string, resBody?: string }} flow
 * @returns {number} the flow id
 */
function addFlow(db, flow) {
	const target = flow.target ?? "/";
	const host = flow.host ?? "lab.local";
	const resHead =
		flow.resHead ?? "HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n";
	const id = createFlow(db, {
		source: "proxy",
		scheme: "http",
		host,
		port: 80,
		method: "GET",
		target,
		reqHead: Buffer.from(
			`GET ${target} HTTP/1.1\r\nHost: ${host}\r\n\r\n`,
			"latin1",
		),
		inScope: true,
	});
	const body = flow.resBody ?? "";
	finishFlow(db, id, {
		state: "complete",
		status: flow.status ?? 200,
		resHead: Buffer.from(resHead, "latin1"),
		resBody: {
			inline: Buffer.from(body, "latin1"),
			ref: null,
			len: body.length,
			seen: null,
			truncated: 0,
		},
	});
	return id;
}

describe("comparer (M10)", () => {
	it("reports two identical messages as equal", () => {
		const raw = Buffer.from(
			"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok",
			"latin1",
		);
		const result = compareMessages(raw, raw);
		expect(result.summary.equal).toBe(true);
		expect(result.summary.changed).toBe(0);
		expect(result.summary.same).toBeGreaterThan(0);
		expect(result.rows.every((r) => r.type === "same")).toBe(true);
	});

	it("reports a changed line", () => {
		const a = Buffer.from(
			"HTTP/1.1 200 OK\r\nX-Token: old\r\n\r\nbody",
			"latin1",
		);
		const b = Buffer.from(
			"HTTP/1.1 200 OK\r\nX-Token: new\r\n\r\nbody",
			"latin1",
		);
		const result = compareMessages(a, b);
		expect(result.summary.equal).toBe(false);
		expect(result.summary.changed).toBe(1);
		const changed = result.rows.find((r) => r.type === "changed");
		expect(changed?.a).toBe("X-Token: old");
		expect(changed?.b).toBe("X-Token: new");
	});

	it("reports lines that exist only on one side", () => {
		const a = Buffer.from("one\r\ntwo\r\nthree", "latin1");
		const b = Buffer.from("one\r\nthree", "latin1");
		const result = compareMessages(a, b);
		expect(result.summary.only_a).toBe(1);
		expect(result.summary.only_b).toBe(0);
		const onlyA = result.rows.find((r) => r.type === "only-a");
		expect(onlyA?.a).toBe("two");
		expect(onlyA?.b).toBeNull();

		const other = compareMessages(b, a);
		expect(other.summary.only_b).toBe(1);
	});

	it("treats CRLF and LF as the same line ending", () => {
		const a = Buffer.from("one\r\ntwo", "latin1");
		const b = Buffer.from("one\ntwo", "latin1");
		expect(compareMessages(a, b).summary.equal).toBe(true);
		expect(splitLines(a)).toEqual(["one", "two"]);
	});

	it("splits a message into lines", () => {
		expect(splitLines(Buffer.from("a\r\nb\r\n", "latin1"))).toEqual(["a", "b"]);
		expect(splitLines(Buffer.alloc(0))).toEqual([]);
	});
});

describe("comparer over REST (M10)", () => {
	it("POST /v1/compare diffs two flows", async () => {
		const db = openDb(":memory:");
		const a = addFlow(db, {
			target: "/one",
			resBody: "hello",
			resHead: "HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\n",
		});
		const b = addFlow(db, {
			target: "/two",
			resBody: "world",
			resHead: "HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\n",
		});
		const app = createApiTestApp({ db });
		cleanups.push(() => app.close());

		const res = await app.inject({
			method: "POST",
			url: "/v1/compare",
			payload: {
				a: { flow_id: a, side: "res" },
				b: { flow_id: b, side: "res" },
			},
		});
		expect(res.statusCode).toBe(200);
		const body =
			/** @type {import("../engine/tools/comparer.js").CompareResult} */ (
				res.json()
			);
		expect(body.summary.equal).toBe(false);
		expect(body.summary.changed).toBe(1);
		const changed = body.rows.find((r) => r.type === "changed");
		expect(changed?.b).toBe("world");

		const missing = await app.inject({
			method: "POST",
			url: "/v1/compare",
			payload: {
				a: { flow_id: 9999, side: "res" },
				b: { flow_id: b, side: "res" },
			},
		});
		expect(missing.statusCode).toBe(404);
	});
});
