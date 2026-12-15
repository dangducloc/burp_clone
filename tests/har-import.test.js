import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { importHar } from "../engine/import/har.js";
import { BlobStore, INLINE_MAX } from "../engine/store/blobs.js";
import {
	getFlowBody,
	listAuditEntries,
	listFlows,
	openDb,
	searchFlows,
} from "../engine/store/repo.js";
import { createApiTestApp } from "./helpers/api.js";

/**
 * Builds a minimal valid HAR around the given entries.
 * @param {unknown[]} entries
 * @returns {unknown}
 */
function har(entries) {
	return {
		log: {
			version: "1.2",
			creator: { name: "test", version: "1.0" },
			entries,
		},
	};
}

/**
 * @param {Partial<Record<string, unknown>>} [overrides]
 * @returns {unknown}
 */
function entry(overrides = {}) {
	return {
		startedDateTime: "2026-10-21T10:00:00.000Z",
		time: 12.4,
		request: {
			method: "GET",
			url: "http://localhost:3000/",
			httpVersion: "HTTP/1.1",
			headers: [{ name: "Host", value: "localhost:3000" }],
			headersSize: -1,
			bodySize: 0,
		},
		response: {
			status: 200,
			statusText: "OK",
			httpVersion: "HTTP/1.1",
			headers: [{ name: "Content-Type", value: "text/html" }],
			content: { size: 5, mimeType: "text/html", text: "hello" },
			headersSize: -1,
			bodySize: 5,
		},
		...overrides,
	};
}

/** @type {string[]} */
const tempDirs = [];

afterEach(() => {
	for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
	tempDirs.length = 0;
});

/** @returns {string} */
function tempBlobDir() {
	const d = mkdtempSync(join(tmpdir(), "bc-har-"));
	tempDirs.push(d);
	return d;
}

describe("importHar", () => {
	it("imports entries as finished reconstructed flows", () => {
		const db = openDb(":memory:");
		const summary = importHar(
			db,
			null,
			har([
				entry(),
				entry({
					request: {
						method: "POST",
						url: "http://localhost:3000/rest/user/login",
						httpVersion: "HTTP/1.1",
						headers: [{ name: "Host", value: "localhost:3000" }],
						headersSize: -1,
						bodySize: 2,
					},
				}),
			]),
		);
		expect(summary).toEqual({ imported: 2, skipped: 0 });

		const flows = listFlows(db, { source: "import" });
		expect(flows).toHaveLength(2);
		const login = flows.find((f) => f.method === "POST");
		expect(login).toBeDefined();
		const loginRow = /** @type {NonNullable<typeof login>} */ (login);
		expect(loginRow.scheme).toBe("http");
		expect(loginRow.host).toBe("localhost");
		expect(loginRow.port).toBe(3000);
		expect(loginRow.target).toBe("/rest/user/login");
		expect(loginRow.state).toBe("complete");
		expect(loginRow.fidelity).toBe("reconstructed");
		expect(loginRow.status).toBe(200);
		expect(loginRow.in_scope).toBe(0);
		expect(loginRow.ts_ms).toBe(Date.parse("2026-10-21T10:00:00.000Z"));
		expect(loginRow.duration_ms).toBe(12);
	});

	it("reconstructs head and body bytes", () => {
		const db = openDb(":memory:");
		importHar(
			db,
			null,
			har([
				entry({
					request: {
						method: "POST",
						url: "http://localhost:3000/api/login",
						httpVersion: "HTTP/1.1",
						headers: [
							{ name: "Host", value: "localhost:3000" },
							{ name: "Content-Type", value: "application/json" },
						],
						headersSize: -1,
						bodySize: 26,
						postData: {
							mimeType: "application/json",
							text: '{"email":"a@b.c","password":"x"}',
						},
					},
					response: {
						status: 401,
						statusText: "Unauthorized",
						httpVersion: "HTTP/1.1",
						headers: [{ name: "Content-Type", value: "application/json" }],
						content: {
							size: 8,
							mimeType: "application/json",
							text: "denied!!",
						},
						headersSize: -1,
						bodySize: 8,
					},
				}),
			]),
		);

		const [flow] = listFlows(db, { source: "import" });
		expect(flow.req_head.toString("latin1")).toBe(
			"POST /api/login HTTP/1.1\r\nHost: localhost:3000\r\nContent-Type: application/json\r\n\r\n",
		);
		expect(/** @type {Buffer} */ (flow.res_head).toString("latin1")).toBe(
			"HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\n\r\n",
		);
		expect(getFlowBody(db, null, flow.id, "req")?.toString("utf8")).toBe(
			'{"email":"a@b.c","password":"x"}',
		);
		expect(getFlowBody(db, null, flow.id, "res")?.toString("utf8")).toBe(
			"denied!!",
		);
	});

	it("decodes base64-marked HAR bodies to raw bytes", () => {
		const db = openDb(":memory:");
		const payload = Buffer.from("fake-png-bytes", "utf8");
		importHar(
			db,
			null,
			har([
				entry({
					response: {
						status: 200,
						statusText: "OK",
						httpVersion: "HTTP/1.1",
						headers: [],
						content: {
							size: payload.length,
							mimeType: "image/x-icon",
							text: payload.toString("base64"),
							encoding: "base64",
						},
						headersSize: -1,
						bodySize: payload.length,
					},
				}),
			]),
		);
		const [flow] = listFlows(db, { source: "import" });
		expect(getFlowBody(db, null, flow.id, "res")).toEqual(payload);
	});

	it("keeps duplicate headers in original order", () => {
		const db = openDb(":memory:");
		importHar(
			db,
			null,
			har([
				entry({
					request: {
						method: "GET",
						url: "http://localhost:3000/",
						httpVersion: "HTTP/1.1",
						headers: [
							{ name: "X-Test", value: "first" },
							{ name: "X-Test", value: "second" },
						],
						headersSize: -1,
						bodySize: 0,
					},
				}),
			]),
		);
		const [flow] = listFlows(db, { source: "import" });
		const head = flow.req_head.toString("latin1");
		expect(head.indexOf("X-Test: first")).toBeLessThan(
			head.indexOf("X-Test: second"),
		);
	});

	it("records FTS-searchable text", () => {
		const db = openDb(":memory:");
		importHar(
			db,
			null,
			har([
				entry({
					response: {
						status: 200,
						statusText: "OK",
						httpVersion: "HTTP/1.1",
						headers: [],
						content: {
							size: 40,
							mimeType: "application/json",
							text: '{"data":[{"id":1,"name":"Apple Juice (1000ml)"}]}',
						},
						headersSize: -1,
						bodySize: 40,
					},
				}),
			]),
		);
		expect(searchFlows(db, "Apple Juice")).toHaveLength(1);
		expect(searchFlows(db, "localhost")).toHaveLength(1);
		expect(searchFlows(db, "no-such-token-anywhere")).toHaveLength(0);
	});

	it("skips entries it cannot represent", () => {
		const db = openDb(":memory:");
		const summary = importHar(
			db,
			null,
			har([
				entry(),
				entry({
					request: {
						method: "GET",
						url: "ftp://localhost:3000/file",
						httpVersion: "HTTP/1.1",
						headers: [],
						headersSize: -1,
						bodySize: 0,
					},
				}),
				{ startedDateTime: "2026-10-21T10:00:05.000Z" },
				"junk",
			]),
		);
		expect(summary).toEqual({ imported: 1, skipped: 3 });
	});

	it("marks bodies that existed but were not exported", () => {
		const db = openDb(":memory:");
		importHar(
			db,
			null,
			har([
				entry({
					request: {
						method: "POST",
						url: "http://localhost:3000/api/upload",
						httpVersion: "HTTP/1.1",
						headers: [],
						headersSize: -1,
						bodySize: 123,
					},
					response: {
						status: 200,
						statusText: "OK",
						httpVersion: "HTTP/1.1",
						headers: [],
						content: { size: 456, mimeType: "text/plain" },
						headersSize: -1,
						bodySize: 456,
					},
				}),
			]),
		);
		const [flow] = listFlows(db, { source: "import" });
		expect(flow.req_body_len).toBe(0);
		expect(flow.req_body_truncated).toBe(1);
		expect(flow.req_body_seen).toBe(123);
		expect(flow.res_body_truncated).toBe(1);
		expect(flow.res_body_seen).toBe(456);
	});

	it("spills large bodies into the blob store", () => {
		const blobStore = new BlobStore(tempBlobDir());
		const db = openDb(":memory:");
		const big = "A".repeat(INLINE_MAX + 1024);
		importHar(
			db,
			blobStore,
			har([
				entry({
					response: {
						status: 200,
						statusText: "OK",
						httpVersion: "HTTP/1.1",
						headers: [],
						content: { size: big.length, mimeType: "text/plain", text: big },
						headersSize: -1,
						bodySize: big.length,
					},
				}),
			]),
		);
		const [flow] = listFlows(db, { source: "import" });
		expect(flow.res_body).toBeNull();
		expect(flow.res_body_ref).toMatch(/^[0-9a-f]{64}$/);
		expect(flow.res_body_len).toBe(big.length);
		expect(flow.res_body_truncated).toBe(0);
		expect(getFlowBody(db, blobStore, flow.id, "res")?.length).toBe(big.length);
	});

	it("truncates large bodies inline without a blob store", () => {
		const db = openDb(":memory:");
		const big = "A".repeat(INLINE_MAX + 1024);
		importHar(
			db,
			null,
			har([
				entry({
					response: {
						status: 200,
						statusText: "OK",
						httpVersion: "HTTP/1.1",
						headers: [],
						content: { size: big.length, mimeType: "text/plain", text: big },
						headersSize: -1,
						bodySize: big.length,
					},
				}),
			]),
		);
		const [flow] = listFlows(db, { source: "import" });
		expect(flow.res_body_len).toBe(INLINE_MAX);
		expect(flow.res_body_seen).toBe(big.length);
		expect(flow.res_body_truncated).toBe(1);
	});

	it("imports websocket entries with their scheme", () => {
		const db = openDb(":memory:");
		importHar(
			db,
			null,
			har([
				entry({
					request: {
						method: "GET",
						url: "wss://localhost:3000/socket.io/",
						httpVersion: "HTTP/1.1",
						headers: [{ name: "Host", value: "localhost:3000" }],
						headersSize: -1,
						bodySize: 0,
					},
					response: {
						status: 101,
						statusText: "Switching Protocols",
						httpVersion: "HTTP/1.1",
						headers: [],
						content: { size: 0, mimeType: "" },
						headersSize: -1,
						bodySize: 0,
					},
				}),
			]),
		);
		const [flow] = listFlows(db, { source: "import" });
		expect(flow.scheme).toBe("wss");
		expect(flow.status).toBe(101);
	});

	it("throws on a file that is not a HAR", () => {
		const db = openDb(":memory:");
		expect(() => importHar(db, null, { log: {} })).toThrow(/invalid HAR/);
		expect(() => importHar(db, null, "not a har")).toThrow(/invalid HAR/);
	});

	it("writes an audit entry for the import", () => {
		const db = openDb(":memory:");
		importHar(db, null, har([entry(), "junk"]));
		const [audit] = listAuditEntries(db);
		expect(audit.actor).toBe("user");
		expect(audit.action).toBe("import_har");
		expect(audit.result_summary).toBe("imported 1, skipped 1");
	});
});

describe("POST /v1/import", () => {
	it("imports a HAR payload end-to-end", async () => {
		const db = openDb(":memory:");
		const app = createApiTestApp({ db });
		const res = await app.inject({
			method: "POST",
			url: "/v1/import",
			payload: /** @type {Record<string, unknown>} */ (har([entry(), entry()])),
		});
		expect(res.statusCode).toBe(200);
		expect(res.json()).toEqual({ imported: 2, skipped: 0 });
		expect(listFlows(db, { source: "import" })).toHaveLength(2);
		await app.close();
	});

	it("rejects payloads that are not a HAR with 400", async () => {
		const db = openDb(":memory:");
		const app = createApiTestApp({ db });
		for (const payload of [{}, { log: {} }, "string", 42]) {
			const res = await app.inject({
				method: "POST",
				url: "/v1/import",
				payload: JSON.stringify(payload),
				headers: { "content-type": "application/json" },
			});
			expect(res.statusCode).toBe(400);
			expect(res.json().error).toBe("invalid-har");
		}
		await app.close();
	});

	it("rejects oversized payloads with 413", async () => {
		const db = openDb(":memory:");
		const app = createApiTestApp({ db, bodyLimit: 512 });
		const big = har([
			entry({
				response: {
					status: 200,
					statusText: "OK",
					httpVersion: "HTTP/1.1",
					headers: [],
					content: {
						size: 2048,
						mimeType: "text/plain",
						text: "A".repeat(2048),
					},
					headersSize: -1,
					bodySize: 2048,
				},
			}),
		]);
		const res = await app.inject({
			method: "POST",
			url: "/v1/import",
			payload: /** @type {any} */ (big),
		});
		expect(res.statusCode).toBe(413);
		await app.close();
	});
});
