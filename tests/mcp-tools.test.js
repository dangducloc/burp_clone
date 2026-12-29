// The MCP tools added after M12: `mutate_flow` (materialize a mutated request
// without sending it) and the read-only discovery tools.
//
// The contract under test: mutate_flow only builds bytes, every discovery
// tool only reads stored state, and none of them touches the network.

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { createMcpServer } from "../engine/api/mcp_server.js";
import {
	addAuditEntry,
	addDomSinkEvent,
	addIntruderResult,
	addOastInteraction,
	addWsMessage,
	createIntruderJob,
	createMacro,
	createOastToken,
	listFlows,
	openDb,
	recordBrowserEvent,
} from "../engine/store/repo.js";
import { chunkedGzipBody } from "./helpers/http.js";

/**
 * Extracts the text of the first content block from a tool result.
 * @param {unknown} res
 * @returns {string}
 */
function resultText(res) {
	const first = /** @type {{ content: Array<{ text?: string }> }} */ (res)
		.content[0];
	return first.text ?? "";
}

/**
 * @param {unknown} res
 * @returns {any} the parsed JSON payload
 */
function resultJson(res) {
	return JSON.parse(resultText(res));
}

/**
 * @param {{ hostRegex?: string }} [opts]
 */
async function makeClient({ hostRegex = "lab" } = {}) {
	const db = openDb(":memory:");
	db.prepare(
		`INSERT INTO scope_rule (kind, host_regex, path_regex, enabled, note)
		 VALUES ('include', ?, NULL, 1, 'test lab')`,
	).run(hostRegex);
	const server = createMcpServer({ db, blobStore: null });
	const clientSide = new Client({ name: "test", version: "0.0.0" });
	const [clientT, serverT] = InMemoryTransport.createLinkedPair();
	await server.connect(serverT);
	await clientSide.connect(clientT);
	return { client: clientSide, db };
}

/**
 * Inserts one complete flow with a custom request head and response.
 * @param {import("better-sqlite3").Database} db
 * @param {{
 *   method?: string,
 *   target?: string,
 *   reqHead?: string,
 *   resHead?: string,
 *   resBody?: string | Buffer,
 *   host?: string,
 *   port?: number,
 *   scheme?: string,
 * }} opts
 * @returns {number} the flow id
 */
function insertFlow(
	db,
	{
		method = "GET",
		target = "/",
		reqHead = undefined,
		resHead = "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok",
		resBody = "",
		host = "lab",
		port = 80,
		scheme = "http",
	},
) {
	const head =
		reqHead ?? `${method} ${target} HTTP/1.1\r\nHost: ${host}\r\n\r\n`;
	const body = Buffer.isBuffer(resBody)
		? resBody
		: Buffer.from(resBody, "latin1");
	const info = db
		.prepare(
			`INSERT INTO flow (ts_ms, source, state, fidelity, in_scope, scheme, host, port, method, target, req_head, req_body, req_body_ref, req_body_len, req_body_seen, req_body_truncated, res_head, res_body, res_body_ref, res_body_len, res_body_seen, res_body_truncated, tls_info, tags, notes, parent_flow_id)
			 VALUES (1, 'proxy', 'complete', 'raw', 1, ?, ?, ?, ?, ?, ?, NULL, NULL, 0, NULL, 0, ?, ?, NULL, ?, NULL, 0, NULL, '[]', '', NULL)`,
		)
		.run(
			scheme,
			host,
			port,
			method,
			target,
			Buffer.from(head, "latin1"),
			Buffer.from(resHead, "latin1"),
			body,
			body.length,
		);
	return Number(info.lastInsertRowid);
}

describe("mutate_flow", () => {
	it("set_point rewrites one insertion point and sends nothing", async () => {
		const { client, db } = await makeClient();
		const id = insertFlow(db, {
			target: "/search?q=hello&page=2",
			reqHead: "GET /search?q=hello&page=2 HTTP/1.1\r\nHost: lab\r\n\r\n",
		});
		const before = listFlows(db).length;

		const res = await client.callTool({
			name: "mutate_flow",
			arguments: {
				flow_id: id,
				mutation: {
					op: "set_point",
					point_id: "query.q",
					value: "1' OR 1=1--",
				},
			},
		});
		expect(res.isError ?? false).toBe(false);
		const out = resultJson(res);
		expect(out.sent).toBe(false);
		expect(out.in_scope).toBe(true);
		expect(out.method).toBe("GET");
		expect(out.target).toBe("/search?q=1%27+OR+1%3D1--&page=2");
		const raw = Buffer.from(/** @type {string} */ (out.request_b64), "base64");
		expect(raw.toString("latin1")).toContain("q=1%27+OR+1%3D1--");
		// the other parameter is untouched
		expect(raw.toString("latin1")).toContain("page=2");
		// nothing was sent and nothing was recorded
		expect(listFlows(db).length).toBe(before);
		await client.close();
	});

	it("set_form rebuilds the captured form with its real fields", async () => {
		const { client, db } = await makeClient();
		const html =
			"<html><body><form method='POST' action='/doLogin'>" +
			"<input name='uid' value=''><input name='passw' value=''>" +
			"</form></body></html>";
		const id = insertFlow(db, {
			target: "/login",
			resHead: `HTTP/1.1 200 OK\r\nContent-Length: ${html.length}\r\n\r\n`,
			resBody: html,
		});

		const res = await client.callTool({
			name: "mutate_flow",
			arguments: {
				flow_id: id,
				mutation: {
					op: "set_form",
					action: "/doLogin",
					values: { uid: "admin", passw: "' OR 1=1#" },
				},
			},
		});
		expect(res.isError ?? false).toBe(false);
		const out = resultJson(res);
		const raw = Buffer.from(/** @type {string} */ (out.request_b64), "base64");
		const text = raw.toString("latin1");
		// the method and action come from the captured form, not from the model
		expect(text.startsWith("POST /doLogin HTTP/1.1\r\n")).toBe(true);
		expect(text).toContain("Host: lab");
		expect(text).toContain("uid=admin");
		expect(text).toContain("passw=%27+OR+1%3D1%23");
		// Content-Length was re-synced with the new body
		const body = text.split("\r\n\r\n")[1] ?? "";
		expect(text).toContain(`Content-Length: ${Buffer.byteLength(body)}`);
		await client.close();
	});

	it("reads chunked gzip forms in context and set_form without changing raw bytes", async () => {
		const { client, db } = await makeClient();
		const html =
			"<html><body><form method='POST' action='/compressedLogin'>" +
			"<input name='uid' value='captured'><input name='passw' value=''>" +
			"</form></body></html>";
		const resBody = chunkedGzipBody(html);
		const id = insertFlow(db, {
			target: "/login",
			resHead:
				"HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nTransfer-Encoding: chunked\r\nContent-Encoding: gzip\r\n\r\n",
			resBody,
		});

		const context = await client.callTool({
			name: "get_endpoint_context",
			arguments: { flow_id: id },
		});
		expect(context.isError ?? false).toBe(false);
		const forms = resultJson(context).forms;
		expect(forms).toHaveLength(1);
		expect(forms[0].action).toBe("/compressedLogin");
		expect(
			forms[0].fields.map((/** @type {{ name: string }} */ f) => f.name),
		).toEqual(["uid", "passw"]);

		const res = await client.callTool({
			name: "mutate_flow",
			arguments: {
				flow_id: id,
				mutation: {
					op: "set_form",
					action: "/compressedLogin",
					values: { uid: "admin", passw: "secret" },
				},
			},
		});
		expect(res.isError ?? false).toBe(false);
		const out = resultJson(res);
		const raw = Buffer.from(/** @type {string} */ (out.request_b64), "base64");
		const text = raw.toString("latin1");
		expect(text.startsWith("POST /compressedLogin HTTP/1.1\r\n")).toBe(true);
		expect(text).toContain("uid=admin");
		expect(text).toContain("passw=secret");
		const stored = /** @type {{ res_body: Buffer }} */ (
			db.prepare("SELECT res_body FROM flow WHERE id = ?").get(id)
		);
		expect(stored.res_body.equals(resBody)).toBe(true);
		await client.close();
	});

	it("refuses an unknown field, an unknown point and a missing flow", async () => {
		const { client, db } = await makeClient();
		const html =
			"<form method='POST' action='/doLogin'><input name='uid' value=''></form>";
		const id = insertFlow(db, {
			target: "/login",
			resHead: `HTTP/1.1 200 OK\r\nContent-Length: ${html.length}\r\n\r\n`,
			resBody: html,
		});

		const badField = await client.callTool({
			name: "mutate_flow",
			arguments: {
				flow_id: id,
				mutation: { op: "set_form", action: "/doLogin", values: { user: "x" } },
			},
		});
		expect(badField.isError).toBe(true);
		expect(resultText(badField)).toContain("unknown-form-field");

		const badPoint = await client.callTool({
			name: "mutate_flow",
			arguments: {
				flow_id: id,
				mutation: { op: "set_point", point_id: "query.nope", value: "x" },
			},
		});
		expect(badPoint.isError).toBe(true);
		expect(resultText(badPoint)).toContain("mutation-target-not-found");

		const noFlow = await client.callTool({
			name: "mutate_flow",
			arguments: {
				flow_id: 9999,
				mutation: { op: "set_point", point_id: "query.q", value: "x" },
			},
		});
		expect(noFlow.isError).toBe(true);
		expect(resultText(noFlow)).toContain("baseline-not-found");
		await client.close();
	});

	it("asks for the missing pieces instead of guessing", async () => {
		const { client } = await makeClient();
		const noValue = await client.callTool({
			name: "mutate_flow",
			arguments: {
				flow_id: 1,
				mutation: { op: "set_point", point_id: "query.q" },
			},
		});
		expect(noValue.isError).toBe(true);
		expect(resultText(noValue)).toContain("point_id and value");

		const noSelector = await client.callTool({
			name: "mutate_flow",
			arguments: { flow_id: 1, mutation: { op: "set_form" } },
		});
		expect(noSelector.isError).toBe(true);
		expect(resultText(noSelector)).toContain("action or form_index");
		await client.close();
	});
});

describe("check_scope", () => {
	it("answers with the scope verdict and the rules behind it", async () => {
		const { client } = await makeClient({ hostRegex: "lab\\.test" });
		const inside = await client.callTool({
			name: "check_scope",
			arguments: { url: "https://lab.test/admin?id=1" },
		});
		expect(inside.isError ?? false).toBe(false);
		const out = resultJson(inside);
		expect(out.in_scope).toBe(true);
		expect(out.host).toBe("lab.test");
		expect(out.path).toBe("/admin?id=1");
		expect(out.scheme).toBe("https");
		expect(/** @type {unknown[]} */ (out.rules)).toHaveLength(1);

		const outside = await client.callTool({
			name: "check_scope",
			arguments: { host: "evil.test", path: "/x" },
		});
		expect(resultJson(outside).in_scope).toBe(false);

		const broken = await client.callTool({
			name: "check_scope",
			arguments: { url: "not a url" },
		});
		expect(broken.isError).toBe(true);
		expect(resultText(broken)).toContain("not a valid URL");
		await client.close();
	});
});

describe("the discovery tools", () => {
	it("list_audit_entries filters by action", async () => {
		const { client, db } = await makeClient();
		addAuditEntry(db, {
			actor: "agent",
			action: "mcp-send",
			params: "{}",
			resultSummary: "sent 1",
		});
		addAuditEntry(db, {
			actor: "user",
			action: "repeater-poc-save",
			params: "{}",
			resultSummary: "parked 1",
		});
		const all = await client.callTool({
			name: "list_audit_entries",
			arguments: {},
		});
		expect(/** @type {unknown[]} */ (resultJson(all))).toHaveLength(2);

		const filtered = await client.callTool({
			name: "list_audit_entries",
			arguments: { action: "mcp-send" },
		});
		const rows = /** @type {Array<{ action: string }>} */ (
			resultJson(filtered)
		);
		expect(rows).toHaveLength(1);
		expect(rows[0].action).toBe("mcp-send");
		await client.close();
	});

	it("list_oast_payloads and list_oast_interactions correlate a callback", async () => {
		const { client, db } = await makeClient();
		const tokenId = createOastToken(db, {
			token: "abc123",
			note: "blind SSRF",
		});
		addOastInteraction(db, {
			token: "abc123",
			tokenId,
			remoteAddr: "10.0.0.9",
			method: "GET",
			path: "/abc123",
			hostHeader: "cb.test",
			headers: [{ name: "user-agent", value: "curl" }],
			body: Buffer.from("ping"),
		});
		addOastInteraction(db, { token: "unknown-token" });

		const payloads = await client.callTool({
			name: "list_oast_payloads",
			arguments: {},
		});
		const tokens = /** @type {Array<{ token: string }>} */ (
			resultJson(payloads)
		);
		expect(tokens).toHaveLength(1);
		expect(tokens[0].token).toBe("abc123");

		const interactions = await client.callTool({
			name: "list_oast_interactions",
			arguments: {},
		});
		const rows = /** @type {Array<{ known: boolean, body_text: string }>} */ (
			resultJson(interactions)
		);
		expect(rows).toHaveLength(2);
		// the unknown callback is still evidence
		expect(rows.some((row) => row.known === false)).toBe(true);
		expect(rows.some((row) => row.body_text === "ping")).toBe(true);
		await client.close();
	});

	it("list_dom_sinks and list_browser_events return what was reported", async () => {
		const { client, db } = await makeClient();
		addDomSinkEvent(db, {
			sink: "innerHTML",
			target: "#result",
			pageUrl: "http://lab/search?q=1",
			value: "1<script>",
			valueLen: 10,
		});
		recordBrowserEvent(db, {
			kind: "correlation",
			flowId: null,
			tabId: "tab-1",
			resourceType: "xhr",
			url: "http://lab/api/items",
			confidence: 0.8,
		});

		const sinks = await client.callTool({
			name: "list_dom_sinks",
			arguments: {},
		});
		const sinkRows = /** @type {Array<{ sink: string }>} */ (resultJson(sinks));
		expect(sinkRows).toHaveLength(1);
		expect(sinkRows[0].sink).toBe("innerHTML");

		const events = await client.callTool({
			name: "list_browser_events",
			arguments: {},
		});
		const eventRows = /** @type {Array<{ tab_id: string }>} */ (
			resultJson(events)
		);
		expect(eventRows).toHaveLength(1);
		expect(eventRows[0].tab_id).toBe("tab-1");
		await client.close();
	});

	it("list_macros keeps the request bytes and the token values out", async () => {
		const { client, db } = await makeClient();
		createMacro(db, {
			name: "login",
			requestB64: Buffer.from(
				"POST /login HTTP/1.1\r\nHost: lab\r\nCookie: s=secret\r\n\r\n",
			).toString("base64"),
			extractions: [{ name: "csrf", pattern: "csrf=(\\w+)" }],
		});
		db.prepare('UPDATE macro SET tokens = \'{"csrf":"abc123"}\'').run();

		const res = await client.callTool({ name: "list_macros", arguments: {} });
		const rows = /** @type {Array<Record<string, unknown>>} */ (
			resultJson(res)
		);
		expect(rows).toHaveLength(1);
		expect(rows[0].name).toBe("login");
		expect(rows[0].token_names).toEqual(["csrf"]);
		expect(JSON.stringify(rows)).not.toContain("abc123");
		expect(JSON.stringify(rows)).not.toContain("request_b64");
		await client.close();
	});

	it("list_intruder_jobs and get_intruder_results expose the run", async () => {
		const { client, db } = await makeClient();
		const jobId = createIntruderJob(db, {
			state: "done",
			mode: "sniper",
			scheme: "http",
			host: "lab",
			port: 80,
			method: "GET",
			target: "/search?q=\xA7",
			templateB64: Buffer.from("GET /search?q=\xA7 HTTP/1.1\r\n\r\n").toString(
				"base64",
			),
			positions: 1,
			payloadCount: 2,
			config: {},
			processors: {},
			payloads: [],
			total: 2,
		});
		addIntruderResult(db, {
			jobId,
			seq: 1,
			position: 1,
			payload: "admin",
			status: 200,
			resLen: 120,
			diff: 12,
			matched: true,
		});
		addIntruderResult(db, {
			jobId,
			seq: 2,
			position: 1,
			payload: "guest",
			status: 200,
			resLen: 100,
			diff: 0,
			matched: false,
		});
		// the manager updates the progress counters as the run advances
		db.prepare(
			"UPDATE intruder_job SET completed = 2, matched = 1 WHERE id = ?",
		).run(jobId);

		const jobs = await client.callTool({
			name: "list_intruder_jobs",
			arguments: {},
		});
		const jobRows = /** @type {Array<Record<string, unknown>>} */ (
			resultJson(jobs)
		);
		expect(jobRows).toHaveLength(1);
		expect(jobRows[0].matched).toBe(1);
		// the template stays out of the listing
		expect(JSON.stringify(jobRows)).not.toContain("template_b64");

		const results = await client.callTool({
			name: "get_intruder_results",
			arguments: { job_id: jobId },
		});
		const resultRows = /** @type {Array<{ payload: string }>} */ (
			resultJson(results)
		);
		expect(resultRows).toHaveLength(2);
		expect(resultRows[0].payload).toBe("admin");

		const matched = await client.callTool({
			name: "get_intruder_results",
			arguments: { job_id: jobId, matched_only: true },
		});
		const matchedRows = /** @type {Array<{ payload: string }>} */ (
			resultJson(matched)
		);
		expect(matchedRows).toHaveLength(1);
		expect(matchedRows[0].payload).toBe("admin");
		await client.close();
	});
});

describe("get_ws_messages", () => {
	it("summarizes frames with redacted previews and never payload bytes", async () => {
		const { client, db } = await makeClient();
		const flowId = insertFlow(db, {
			target: "/chat",
			reqHead: "GET /chat HTTP/1.1\r\nHost: lab\r\nUpgrade: websocket\r\n\r\n",
			resHead: "HTTP/1.1 101 Switching Protocols\r\n\r\n",
			resBody: Buffer.alloc(0),
		});
		addWsMessage(db, {
			flowId,
			direction: "client_to_server",
			opcode: 1,
			payload: Buffer.from("login token=sk-live-abcdefghijklmnop1234", "utf8"),
			size: 38,
		});
		addWsMessage(db, {
			flowId,
			direction: "server_to_client",
			opcode: 2,
			payload: Buffer.from([0x00, 0x01, 0x02]),
			size: 3,
		});
		addWsMessage(db, {
			flowId,
			direction: "server_to_client",
			opcode: 1,
			payload: Buffer.alloc(2 * 1024 * 1024, 0x61),
			size: 2 * 1024 * 1024,
			note: "truncated at 1048576 bytes",
		});

		const res = await client.callTool({
			name: "get_ws_messages",
			arguments: { flow_id: flowId },
		});
		const rows = /** @type {Array<Record<string, unknown>>} */ (
			resultJson(res)
		);
		expect(rows).toHaveLength(3);
		expect(rows[0]).toMatchObject({
			direction: "client_to_server",
			opcode: 1,
			size: 38,
			disposition: "forwarded",
			via: null,
		});
		// the text preview is redacted on egress — the key value never leaves
		const preview = String(rows[0].text_preview);
		expect(preview).toContain("login");
		expect(preview).not.toContain("sk-live-abcdefghijklmnop1234");
		// binary frames report their size, never bytes
		expect(rows[1].text_preview).toBeUndefined();
		// the truncation note survives so the summary is honest
		expect(rows[2].note).toBe("truncated at 1048576 bytes");
		const asText = resultText(res);
		expect(asText).not.toContain("payload_b64");
		await client.close();
	});

	it("refuses an unknown flow as a tool error", async () => {
		const { client } = await makeClient();
		const res = await client.callTool({
			name: "get_ws_messages",
			arguments: { flow_id: 999 },
		});
		expect(/** @type {{ isError?: boolean }} */ (res).isError).toBe(true);
		expect(resultText(res)).toContain("not found");
		await client.close();
	});
});
