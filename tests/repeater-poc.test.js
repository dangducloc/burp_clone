// The Repeater POC queue (ADR-24): parking a proof-of-concept sends nothing,
// the target must be in scope, and the UI takes every POC exactly once.
import { afterEach, describe, expect, it } from "vitest";
import { OutOfScopeError } from "../engine/pipeline/sender.js";
import {
	addScopeRule,
	getRepeaterPoc,
	listAuditEntries,
	listRepeaterPocs,
	openDb,
} from "../engine/store/repo.js";
import { parkRepeaterPoc } from "../engine/tools/repeater.js";
import { createApiTestApp } from "./helpers/api.js";

/** @type {Array<() => Promise<void>>} */
const cleanups = [];
afterEach(async () => {
	for (const c of cleanups.reverse()) await c();
	cleanups.length = 0;
});

/**
 * A database with one include rule for `lab`.
 * @param {string} [hostRegex]
 * @returns {import("better-sqlite3").Database}
 */
function dbWithScope(hostRegex = "lab") {
	const db = openDb(":memory:");
	addScopeRule(db, { kind: "include", hostRegex });
	return db;
}

/**
 * @param {string} host
 * @param {string} [path]
 * @returns {Buffer}
 */
function requestBytes(host, path = "/poc") {
	return Buffer.from(
		`POST ${path} HTTP/1.1\r\nHost: ${host}\r\nContent-Length: 5\r\n\r\nhello`,
		"latin1",
	);
}

describe("parking a Repeater POC", () => {
	it("stores the exact request bytes and sends nothing", () => {
		const db = dbWithScope();
		const raw = requestBytes("lab.test");
		const poc = parkRepeaterPoc({
			db,
			poc: { raw, name: "SQLi ?id=1", notes: "boolean test" },
		});
		expect(poc.name).toBe("SQLi ?id=1");
		expect(poc.host).toBe("lab.test");
		expect(poc.target).toBe("/poc");
		expect(poc.method).toBe("POST");
		// the parked bytes are byte-exact (ADR-2)
		const row = getRepeaterPoc(db, poc.id);
		expect(row).toBeDefined();
		if (row === undefined) throw new Error("poc not stored");
		expect(
			Buffer.concat([row.req_head, row.req_body ?? Buffer.alloc(0)]).toString(
				"latin1",
			),
		).toBe(raw.toString("latin1"));
		// nothing was sent: no flow was recorded
		const count = db.prepare("SELECT COUNT(*) AS n FROM flow").get();
		expect(/** @type {{ n: number }} */ (count).n).toBe(0);
	});

	it("refuses an out-of-scope target", () => {
		const db = dbWithScope("other");
		expect(() =>
			parkRepeaterPoc({ db, poc: { raw: requestBytes("lab.test") } }),
		).toThrow(OutOfScopeError);
		expect(listRepeaterPocs(db)).toHaveLength(0);
	});

	it("refuses a request the Repeater could not route", () => {
		const db = dbWithScope();
		expect(() =>
			parkRepeaterPoc({
				db,
				poc: { raw: Buffer.from("GET /x HTTP/1.1 no blank line", "latin1") },
			}),
		).toThrow(/not terminated/);
		expect(() =>
			parkRepeaterPoc({
				db,
				poc: { raw: Buffer.from("GET /x HTTP/1.1\r\n\r\n", "latin1") },
			}),
		).toThrow(/Host header/);
	});
});

describe("the POC queue over REST", () => {
	it("parks, lists and hands a POC to the UI exactly once", async () => {
		const db = dbWithScope();
		const app = createApiTestApp({ db });
		cleanups.push(() => app.close());
		const raw = requestBytes("lab.test");

		const created = await app.inject({
			method: "POST",
			url: "/v1/repeater/pocs",
			payload: {
				name: "POC #1",
				raw_b64: raw.toString("base64"),
				notes: "stored XSS",
			},
		});
		expect(created.statusCode).toBe(201);
		expect(created.json().poc.id).toBeGreaterThan(0);

		const list = await app.inject({ method: "GET", url: "/v1/repeater/pocs" });
		expect(list.json().pocs).toHaveLength(1);
		expect(list.json().pocs[0].name).toBe("POC #1");

		const claim = await app.inject({
			method: "POST",
			url: "/v1/repeater/pocs/claim",
			payload: {},
		});
		const pocs = claim.json().pocs;
		expect(pocs).toHaveLength(1);
		expect(Buffer.from(pocs[0].request_b64, "base64").toString("latin1")).toBe(
			raw.toString("latin1"),
		);

		// a second claim finds nothing — the POC was handed off once
		const again = await app.inject({
			method: "POST",
			url: "/v1/repeater/pocs/claim",
			payload: {},
		});
		expect(again.json().pocs).toHaveLength(0);
		// the row stays, marked as claimed
		expect(listRepeaterPocs(db, { claimed: true })).toHaveLength(1);
		expect(listRepeaterPocs(db, { claimed: false })).toHaveLength(0);
	});

	it("reports out-of-scope and unroutable requests as errors", async () => {
		const db = dbWithScope("other");
		const app = createApiTestApp({ db });
		cleanups.push(() => app.close());

		const blocked = await app.inject({
			method: "POST",
			url: "/v1/repeater/pocs",
			payload: { raw_b64: requestBytes("lab.test").toString("base64") },
		});
		expect(blocked.statusCode).toBe(403);
		expect(blocked.json().error).toBe("out-of-scope");

		const invalid = await app.inject({
			method: "POST",
			url: "/v1/repeater/pocs",
			payload: {
				raw_b64: Buffer.from(
					"GET /x HTTP/1.1 no blank line",
					"latin1",
				).toString("base64"),
			},
		});
		expect(invalid.statusCode).toBe(400);
		expect(invalid.json().error).toBe("invalid-request");
	});

	it("leaves an audit entry for a parked POC", async () => {
		const db = dbWithScope();
		const app = createApiTestApp({ db });
		cleanups.push(() => app.close());
		await app.inject({
			method: "POST",
			url: "/v1/repeater/pocs",
			payload: { raw_b64: requestBytes("lab.test").toString("base64") },
		});
		const entries = listAuditEntries(db);
		expect(entries.some((e) => e.action === "repeater-poc-save")).toBe(true);
	});
});
