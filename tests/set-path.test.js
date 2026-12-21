// Stage 2.6 — `set_path` mutation and path-segment insertion points:
// percent-encoding of reserved/non-ASCII characters, traversal refusal,
// query preservation, scope re-check, and path points in the endpoint
// context.
import http from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { createMcpServer } from "../engine/api/mcp_server.js";
import { sendRaw } from "../engine/pipeline/sender.js";
import { listFlows, openDb } from "../engine/store/repo.js";
import {
	resolveSendRequest,
	runGetEndpointContext,
} from "../engine/tools/probe/index.js";
import {
	applyPathMutation,
	applySetPath,
} from "../engine/tools/probe/path_mutation.js";
import { extractInsertionPoints } from "../engine/tools/probe/points.js";

/** @type {Array<import("node:http").Server | undefined>} */
const origins = [];
afterEach(async () => {
	for (const origin of origins.reverse()) {
		if (origin === undefined) continue;
		origin.closeAllConnections?.();
		await new Promise((resolve) => origin.close(resolve));
	}
	origins.length = 0;
});

/**
 * A loopback origin answering every path with the same body.
 */
async function makeOrigin() {
	const server = http.createServer((_req, res) => {
		res.writeHead(200, { "content-type": "text/plain", "content-length": 2 });
		res.end("ok");
	});
	await new Promise((resolve) =>
		server.listen(0, "127.0.0.1", () => resolve(undefined)),
	);
	origins.push(server);
	const port = /** @type {import("node:net").AddressInfo} */ (server.address())
		.port;
	return { port };
}

/**
 * Records one baseline GET through the shared sender.
 * @param {import("better-sqlite3").Database} db
 * @param {number} port
 * @param {string} target
 */
async function recordGet(db, port, target) {
	const raw = Buffer.from(
		`GET ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`,
		"latin1",
	);
	return sendRaw({ db, raw, source: "repeater", scheme: "http", port });
}

/** @param {import("better-sqlite3").Database} db */
function labScope(db) {
	db.prepare(
		`INSERT INTO scope_rule (kind, host_regex, path_regex, enabled, note)
		 VALUES ('include', '127[.]0[.]0[.]1', NULL, 1, 'path lab')`,
	).run();
}

/** @param {Buffer} raw */
function requestLine(raw) {
	return raw.toString("latin1").split("\r\n")[0];
}

describe("set_path mutation (Stage 2.6)", () => {
	it("replaces the path, preserves the query and encodes reserved/non-ASCII", () => {
		const raw = Buffer.from(
			"GET /api/account/1?filter=a%20b HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
			"latin1",
		);
		const mutated = /** @type {Buffer} */ (
			applyPathMutation(raw, "/api/account/2;download")
		);
		expect(requestLine(mutated)).toBe(
			"GET /api/account/2%3Bdownload?filter=a%20b HTTP/1.1",
		);
		const unicode = /** @type {Buffer} */ (
			applyPathMutation(raw, "/fïle/päth")
		);
		expect(requestLine(unicode)).toBe(
			"GET /f%C3%AFle/p%C3%A4th?filter=a%20b HTTP/1.1",
		);
		// head framing and headers survive untouched
		expect(mutated.toString("latin1")).toContain("Host: 127.0.0.1\r\n\r\n");
	});

	it("refuses traversal, fragments, backslashes and queries in the value", () => {
		const raw = Buffer.from(
			"GET /api/x HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
			"latin1",
		);
		for (const bad of [
			"/api/../admin",
			"/api/%2e%2e/admin",
			"/api/%2E%2E/admin",
			"/api/x#frag",
			"/api/x\\y",
			"/api/x?y=1",
			"",
		]) {
			const refused = applyPathMutation(raw, bad);
			expect("code" in refused ? refused.code : "no-refusal").not.toBe(
				"no-refusal",
			);
		}
		expect(
			/** @type {{ code: string }} */ (applyPathMutation(raw, "/api/..")).code,
		).toBe("path-traversal-refused");
	});

	it("refuses absolute-form targets", () => {
		const raw = Buffer.from(
			"GET http://127.0.0.1/api/x HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
			"latin1",
		);
		const refused = /** @type {{ code: string }} */ (
			applyPathMutation(raw, "/api/y")
		);
		expect(refused.code).toBe("path-mutation-unsupported");
	});

	it("re-checks scope after the path changes", async () => {
		const db = openDb(":memory:");
		labScope(db);
		const { port } = await makeOrigin();
		await recordGet(db, port, "/api/account/1");
		const flow = /** @type {Record<string, any>} */ (listFlows(db)[0]);
		const ctx = { db, blobStore: null };
		const ok = applySetPath(
			ctx,
			flow,
			Buffer.from(flow.req_head),
			"/api/account/2",
		);
		expect("code" in ok).toBe(false);
		// a path-scoped scope rule refuses the escape
		db.prepare("DELETE FROM scope_rule").run();
		db.prepare(
			`INSERT INTO scope_rule (kind, host_regex, path_regex, enabled, note)
			 VALUES ('include', '127[.]0[.]0[.]1', '^/api/', 1, 'api only')`,
		).run();
		const refused = /** @type {{ code: string }} */ (
			applySetPath(ctx, flow, Buffer.from(flow.req_head), "/admin/panel")
		);
		expect(refused.code).toBe("out-of-scope");
	});

	it("flows through mutate_flow end to end via MCP", async () => {
		const db = openDb(":memory:");
		labScope(db);
		const { port } = await makeOrigin();
		const { flowId } = await recordGet(db, port, "/api/account/1");
		const server = createMcpServer({ db, blobStore: null });
		const client = new Client({ name: "test", version: "0.0.0" });
		const [clientT, serverT] = InMemoryTransport.createLinkedPair();
		await server.connect(serverT);
		await client.connect(clientT);
		const res = await client.callTool({
			name: "mutate_flow",
			arguments: {
				flow_id: flowId,
				mutation: { op: "set_path", value: "/api/account/2" },
			},
		});
		expect(res.isError ?? false).toBe(false);
		const first = /** @type {{ content: Array<{ text?: string }> }} */ (res)
			.content[0];
		const out = JSON.parse(first.text ?? "{}");
		const raw = Buffer.from(out.request_b64, "base64");
		expect(requestLine(raw)).toBe("GET /api/account/2 HTTP/1.1");
		expect(out.sent).toBe(false);
		await client.close();
	});
});

describe("path insertion points (Stage 2.6)", () => {
	it("exposes path segments as insertion points and encodes replacements", async () => {
		const db = openDb(":memory:");
		labScope(db);
		const { port } = await makeOrigin();
		const { flowId, flowId: _unused } = await recordGet(
			db,
			port,
			"/api/account/42?x=1",
		);
		const flow = /** @type {Record<string, any>} */ (
			db.prepare("SELECT * FROM flow WHERE id = ?").get(flowId)
		);
		const raw = Buffer.from(flow.req_head);
		const points = extractInsertionPoints(raw);
		const pathPoints = points.filter((point) => point.location === "path");
		expect(pathPoints.map((point) => `${point.id}=${point.original}`)).toEqual([
			"path.0=api",
			"path.1=account",
			"path.2=42",
		]);
		// set_point on a path segment percent-encodes the replacement
		const resolved = resolveSendRequest(
			{ db, blobStore: null },
			{
				mode: "flow_baseline",
				flow_id: flowId,
				mutation: {
					op: "set_point",
					point_id: "path.2",
					value: "44/..%2fadmin",
				},
			},
		);
		expect("code" in resolved).toBe(false);
		if (!("code" in resolved)) {
			expect(requestLine(resolved.raw)).toBe(
				"GET /api/account/44%2F..%252fadmin?x=1 HTTP/1.1",
			);
		}
	});

	it("surfaces path points in get_endpoint_context without values", async () => {
		const db = openDb(":memory:");
		labScope(db);
		const { port } = await makeOrigin();
		const { flowId } = await recordGet(db, port, "/api/account/42");
		const context = JSON.parse(
			runGetEndpointContext({ db, blobStore: null }, { flow_id: flowId }),
		);
		const points = /** @type {Array<Record<string, any>>} */ (
			/** @type {Record<string, any>} */ (context).request.points
		);
		const pathPoints = points.filter((point) => point.location === "path");
		expect(pathPoints.length).toBe(3);
		for (const point of pathPoints) {
			expect(point.value_present).toBeDefined();
			expect(point).not.toHaveProperty("value");
		}
	});
});
