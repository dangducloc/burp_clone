import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	runDiffResponses,
	runGetResponse,
	runGetSitemap,
	runSearchHistory,
} from "../engine/chat/tools.js";
import { BlobStore } from "../engine/store/blobs.js";
import {
	createFlow,
	finishFlow,
	openDb,
	recordFlowText,
} from "../engine/store/repo.js";

/**
 * Seeds one complete flow and returns its id. The request carries an
 * Authorization header and the response two Set-Cookie headers — exactly
 * what the redaction rules must handle.
 * @param {import("better-sqlite3").Database} db
 * @param {{ body?: Buffer, target?: string, method?: string }} [opts]
 * @returns {number}
 */
function seedFlow(db, opts = {}) {
	const body = opts.body ?? Buffer.from("<html>ok</html>");
	const id = createFlow(db, {
		source: "proxy",
		scheme: "http",
		host: "localhost",
		port: 3000,
		method: opts.method ?? "GET",
		target: opts.target ?? "/api/users",
		reqHead: Buffer.from(
			"GET /api/users HTTP/1.1\r\nHost: localhost:3000\r\nAuthorization: Bearer secret-token\r\nCookie: session=abc123\r\n",
			"latin1",
		),
		reqBody: { inline: null, ref: null, len: 0, seen: null, truncated: 0 },
		inScope: true,
	});
	finishFlow(db, id, {
		status: 200,
		resHead: Buffer.from(
			"HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nSet-Cookie: sid=secret1; Path=/\r\nSet-Cookie: theme=dark; Path=/\r\n",
			"latin1",
		),
		resBody: {
			inline: body,
			ref: null,
			len: body.length,
			seen: null,
			truncated: 0,
		},
		resContentType: "text/html",
	});
	recordFlowText(db, id, {
		host: "localhost",
		target: opts.target ?? "/api/users",
		reqHeaders: "Host: localhost:3000",
		resHeaders: "Content-Type: text/html",
		reqBody: null,
		resBody: body.toString("latin1"),
	});
	return id;
}

/**
 * @returns {{ ctx: { db: import("better-sqlite3").Database, blobStore: BlobStore }, ids: number[] }}
 */
function makeCtx() {
	const dir = mkdtempSync(join(tmpdir(), "chat-tools-"));
	const db = openDb(join(dir, "test.sqlite"));
	const blobStore = new BlobStore(join(dir, "blobs"));
	const ctx = { db, blobStore };
	const ids = [
		seedFlow(db),
		seedFlow(db, {
			method: "POST",
			target: "/api/login",
			body: Buffer.from('{"token":"supersecretvalue"}'),
		}),
	];
	return { ctx, ids };
}

describe("search_history executor", () => {
	it("returns summaries only — never bodies or heads", () => {
		const { ctx } = makeCtx();
		const rows = JSON.parse(runSearchHistory(ctx, {}));
		expect(rows).toHaveLength(2);
		for (const row of rows) {
			expect(Object.keys(row)).toEqual([
				"id",
				"ts",
				"method",
				"url",
				"status",
				"res_content_type",
				"res_body_len",
				"set_cookies",
				"source",
			]);
		}
		expect(rows[0].set_cookies).toBe(2);
	});

	it("full-text search finds body text and respects the host filter", () => {
		const { ctx } = makeCtx();
		const hits = JSON.parse(
			runSearchHistory(ctx, { query: "supersecretvalue" }),
		);
		expect(hits).toHaveLength(1);
		expect(hits[0].method).toBe("POST");
		const none = JSON.parse(
			runSearchHistory(ctx, { query: "supersecretvalue", host: "other" }),
		);
		expect(none).toHaveLength(0);
	});
});

describe("get_response executor", () => {
	it("redacts credential values but keeps cookie names", () => {
		const { ctx, ids } = makeCtx();
		const out = JSON.parse(runGetResponse(ctx, { flow_id: ids[0] }));
		expect(out.request.head).toContain("Authorization: (redacted)");
		expect(out.request.head).toContain("Cookie: (redacted)");
		expect(out.request.head).not.toContain("secret-token");
		expect(out.response.head).toContain("sid=(redacted)");
		expect(out.response.head).toContain("theme=(redacted)");
		expect(out.response.head).not.toContain("secret1");
	});

	it("truncates the body to max_bytes and reports the real length", () => {
		const { ctx } = makeCtx();
		const long = Buffer.from(`<html>${"x".repeat(100)}</html>`);
		const id = seedFlow(ctx.db, { body: long });
		// max_bytes is schema-clamped to [64, 16384]
		const out = JSON.parse(runGetResponse(ctx, { flow_id: id, max_bytes: 64 }));
		expect(out.response.body).toHaveLength(64);
		expect(out.response.body_len).toBe(long.length);
		expect(out.response.truncated).toBe(true);
	});

	it("answers with a JSON error for unknown flow ids", () => {
		const { ctx } = makeCtx();
		const out = JSON.parse(runGetResponse(ctx, { flow_id: 999 }));
		expect(out.error).toContain("no flow with id 999");
	});

	it("returns the request body alongside the response body", () => {
		const { ctx, ids } = makeCtx();
		const out = JSON.parse(runGetResponse(ctx, { flow_id: ids[0] }));
		// seedFlow sends no request body for the GET — null, not missing
		expect(out.request.body).toBeNull();
		expect(out.request.body_len).toBe(0);
		// the response side is untouched by the request-body addition
		expect(out.response.body).toBe("<html>ok</html>");
	});

	it("truncates the request body to max_bytes too", () => {
		const { ctx } = makeCtx();
		const creds = JSON.stringify({ password: "x".repeat(200) });
		const id = createFlow(ctx.db, {
			source: "proxy",
			scheme: "http",
			host: "localhost",
			port: 3000,
			method: "POST",
			target: "/api/login",
			reqHead: Buffer.from(
				"POST /api/login HTTP/1.1\r\nHost: localhost:3000\r\nAuthorization: Bearer t\r\n",
				"latin1",
			),
			reqBody: {
				inline: Buffer.from(creds, "utf8"),
				ref: null,
				len: creds.length,
				seen: null,
				truncated: 0,
			},
			inScope: true,
		});
		finishFlow(ctx.db, id, {
			status: 200,
			resHead: Buffer.from("HTTP/1.1 200 OK\r\n", "latin1"),
			resBody: { inline: null, ref: null, len: 0, seen: null, truncated: 0 },
			resContentType: "text/plain",
		});
		const out = JSON.parse(runGetResponse(ctx, { flow_id: id, max_bytes: 64 }));
		expect(out.request.body).toHaveLength(64);
		expect(out.request.body_len).toBe(creds.length);
		expect(out.request.truncated).toBe(true);
	});
});

describe("diff_responses executor", () => {
	it("returns both exchanges side by side", () => {
		const { ctx, ids } = makeCtx();
		const out = JSON.parse(
			runDiffResponses(ctx, { flow_id_a: ids[0], flow_id_b: ids[1] }),
		);
		expect(out.a.request.method).toBe("GET");
		expect(out.b.request.method).toBe("POST");
		expect(out.a.response.truncated).toBe(false);
	});

	it("reports a missing side as an error instead of failing", () => {
		const { ctx, ids } = makeCtx();
		const out = JSON.parse(
			runDiffResponses(ctx, { flow_id_a: ids[0], flow_id_b: 999 }),
		);
		expect(out.a.error).toBeUndefined();
		expect(out.b.error).toContain("no flow with id 999");
	});
});

describe("get_sitemap executor", () => {
	it("groups rows per method+target like the Sitemap tab", () => {
		const { ctx } = makeCtx();
		const rows = JSON.parse(runGetSitemap(ctx, {}));
		expect(rows).toHaveLength(2);
		const login = rows.find((/** @type {any} */ r) => r.method === "POST");
		expect(login).toMatchObject({
			host: "localhost",
			target: "/api/login",
			count: 1,
		});
		expect(login.statuses).toBe("200");
	});
});
