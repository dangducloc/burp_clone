// Phase 3 Stage 0.2 — explicit target resolution everywhere a send happens.
// An origin-form request without an explicit scheme is refused
// `target-ambiguous` pre-socket; absolute-form bytes state their own target;
// every send path surfaces the resolved origin.

import net from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { createMcpServer } from "../engine/api/mcp_server.js";
import { runAuthzMatrix } from "../engine/authz/manager.js";
import { sendRaw, TargetAmbiguousError } from "../engine/pipeline/sender.js";
import { listAuditEntries, listFlows, openDb } from "../engine/store/repo.js";
import { IntruderManager } from "../engine/tools/intruder/index.js";

/** @param {string} s */
const buf = (s) => Buffer.from(s, "latin1");

/**
 * @param {(sock: net.Socket) => void} onConnection
 * @returns {Promise<{ port: number, close: () => Promise<void> }>}
 */
async function origin(onConnection) {
	const server = net.createServer(onConnection);
	await new Promise((resolve) =>
		server.listen(0, "127.0.0.1", () => resolve(undefined)),
	);
	const address = server.address();
	const port =
		typeof address === "object" && address !== null ? address.port : 0;
	return {
		port,
		close: () =>
			new Promise((resolve) => server.close(() => resolve(undefined))),
	};
}

/**
 * @param {string} hostRegex
 */
async function makeClient(hostRegex = "127\\.0\\.0\\.1") {
	const db = openDb(":memory:");
	db.prepare(
		"INSERT INTO scope_rule (kind, host_regex, path_regex, enabled, note) VALUES ('include', ?, NULL, 1, '')",
	).run(hostRegex);
	const server = createMcpServer({ db, blobStore: null });
	const clientSide = new Client({ name: "test", version: "0.0.0" });
	const [clientT, serverT] = InMemoryTransport.createLinkedPair();
	await server.connect(serverT);
	await clientSide.connect(clientT);
	return { client: clientSide, db };
}

describe("sendRaw target resolution", () => {
	it("refuses an origin-form request without a scheme hint, pre-socket, with an audit entry", async () => {
		const db = openDb(":memory:");
		await expect(
			sendRaw({
				db,
				raw: buf("GET /x HTTP/1.1\r\nHost: lab.test\r\n\r\n"),
			}),
		).rejects.toThrowError(TargetAmbiguousError);
		expect(listFlows(db)).toHaveLength(0);
		const audit = listAuditEntries(db);
		expect(
			audit.some((a) => a.action === "send-blocked-target-ambiguous"),
		).toBe(true);
	});

	it("accepts absolute-form bytes and states the resolved target", async () => {
		const up = await origin((sock) => {
			sock.on("data", (d) => {
				if (!d.toString().includes("https")) {
					sock.write(buf("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok"));
				}
			});
		});
		try {
			// plain http absolute-form over a real listener
			const db = openDb(":memory:");
			db.prepare(
				"INSERT INTO scope_rule (kind, host_regex, path_regex, enabled, note) VALUES ('include', '127\\.0\\.0\\.1', NULL, 1, '')",
			).run();
			const { target, status } = await sendRaw({
				db,
				raw: buf(
					`GET http://127.0.0.1:${up.port}/x HTTP/1.1\r\nHost: 127.0.0.1:${up.port}\r\nConnection: close\r\n\r\n`,
				),
			});
			expect(status).toBe(200);
			expect(target).toEqual({
				scheme: "http",
				host: "127.0.0.1",
				port: up.port,
				path: "/x",
			});
		} finally {
			await up.close();
		}
	});

	it("records the resolved scheme on the flow", async () => {
		const db = openDb(":memory:");
		db.prepare(
			"INSERT INTO scope_rule (kind, host_regex, path_regex, enabled, note) VALUES ('include', 'lab\\.test', NULL, 1, '')",
		).run();
		const httpsAbsolute = buf(
			"GET https://lab.test/x HTTP/1.1\r\nHost: lab.test\r\n\r\n",
		);
		// the https connection will fail (no listener, no DNS) — but the flow
		// records the resolved https target and no ambiguity error is thrown
		await expect(sendRaw({ db, raw: httpsAbsolute })).rejects.toThrow(
			/ENOTFOUND|ECONNREFUSED|connect/i,
		);
		const flows = listFlows(db);
		expect(flows).toHaveLength(1);
		expect(flows[0]?.scheme).toBe("https");
		expect(flows[0]?.port).toBe(443);
	});
});

describe("MCP send_request target resolution", () => {
	it("refuses a send without an explicit scheme (no silent http default)", async () => {
		const { client, db } = await makeClient();
		const res = await client.callTool({
			name: "send_request",
			arguments: {
				request_b64: buf("GET /x HTTP/1.1\r\nHost: lab.test\r\n\r\n").toString(
					"base64",
				),
			},
		});
		expect(res.isError).toBe(true);
		const text = /** @type {{ content: Array<{ text: string }> }} */ (res)
			.content[0].text;
		expect(text).toContain("target-ambiguous");
		expect(listFlows(db)).toHaveLength(0);
	});

	it("sends with an explicit scheme and surfaces the resolved target", async () => {
		const up = await origin((sock) => {
			sock.on("data", () => {
				sock.write(buf("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok"));
			});
		});
		try {
			const { client, db } = await makeClient();
			const res = await client.callTool({
				name: "send_request",
				arguments: {
					request_b64: buf(
						`GET /x HTTP/1.1\r\nHost: 127.0.0.1:${up.port}\r\nConnection: close\r\n\r\n`,
					).toString("base64"),
					scheme: "http",
				},
			});
			expect(res.isError).toBeUndefined();
			const payload = JSON.parse(
				/** @type {{ content: Array<{ text: string }> }} */ (res).content[0]
					.text,
			);
			expect(payload.resolved_target).toEqual({
				scheme: "http",
				host: "127.0.0.1",
				port: up.port,
				path: "/x",
			});
			expect(listFlows(db, { source: "agent" })).toHaveLength(1);
		} finally {
			await up.close();
		}
	});
});

describe("Intruder target resolution", () => {
	it("refuses an origin-form template without config.scheme", () => {
		const db = openDb(":memory:");
		db.prepare(
			"INSERT INTO scope_rule (kind, host_regex, path_regex, enabled, note) VALUES ('include', '127\\.0\\.0\\.1', NULL, 1, '')",
		).run();
		const manager = new IntruderManager({ db, payloadDir: "data/payloads" });
		// §-marked payload position, origin-form target, no scheme hint
		expect(() =>
			manager.start({
				raw: buf(
					"POST /login HTTP/1.1\r\nHost: 127.0.0.1:3000\r\nContent-Length: 7\r\n\r\nuser=\xA71\xA7",
				),
				mode: "sniper",
				payload_sets: [{ type: "manual", values: ["1"] }],
			}),
		).toThrowError(/target-ambiguous/);
	});
});

describe("authz matrix target resolution", () => {
	it("replays an https baseline flow over https, not a guessed scheme", async () => {
		const db = openDb(":memory:");
		db.prepare(
			"INSERT INTO scope_rule (kind, host_regex, path_regex, enabled, note) VALUES ('include', 'lab\\.test', NULL, 1, '')",
		).run();
		// a recorded https baseline flow (no live listener: the send fails,
		// but the recorded authz flow shows the resolution was https:8443)
		const flowId = Number(
			db
				.prepare(
					`INSERT INTO flow (ts_ms, source, scheme, host, port, method, target, req_head, fidelity, in_scope, state)
					 VALUES (?, 'proxy', 'https', 'lab.test', 8443, 'GET', '/x', ?, 'raw', 1, 'complete')`,
				)
				.run(Date.now(), buf("GET /x HTTP/1.1\r\nHost: lab.test\r\n\r\n"))
				.lastInsertRowid,
		);
		await expect(
			runAuthzMatrix(db, null, {
				baselineFlowId: flowId,
				roles: [{ name: "admin", headers: {} }],
			}),
		).rejects.toThrow(/ENOTFOUND|ECONNREFUSED|connect|timeout/i);
		const authzFlows = listFlows(db, { source: "authz" });
		expect(authzFlows).toHaveLength(1);
		expect(authzFlows[0]?.scheme).toBe("https");
		expect(authzFlows[0]?.port).toBe(8443);
	});
});
