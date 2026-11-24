import http from "node:http";
import { describe, expect, it } from "vitest";
import { assertWriteAllowed, hashConfirmedRequest } from "../agent/guard.js";
import { createApiApp } from "../engine/api/rest.js";
import { ChatManager } from "../engine/chat/manager.js";
import {
	addScopeRule,
	createFlow,
	finishFlow,
	listAuditEntries,
	openDb,
} from "../engine/store/repo.js";

/**
 * Fakes a provider from a step script; records the tools it was offered.
 * @param {Array<{
 *   text?: string,
 *   toolCalls?: Array<{ id: string, name: string, input: unknown }>,
 * }>} steps
 */
function fakeProvider(steps) {
	let i = 0;
	/** @type {any[][]} */
	const offered = [];
	return {
		id: "fake",
		model: "fake-model",
		offered,
		/**
		 * @param {{ tools: any[] }} _req
		 */
		async respond({ tools }) {
			offered.push(tools);
			const step = steps[Math.min(i, steps.length - 1)];
			i++;
			return {
				text: step.text ?? "",
				toolCalls: step.toolCalls ?? [],
				usage: { promptTokens: 1, completionTokens: 1 },
			};
		},
	};
}

/**
 * A local HTTP server that records each request's method, URL and headers.
 * @returns {{
 *   received: string[],
 *   receivedBodies: string[],
 *   listen: () => Promise<number>,
 *   close: () => Promise<unknown>,
 * }}
 */
function makeTargetServer() {
	/** @type {string[]} */
	const received = [];
	/** @type {string[]} */
	const receivedBodies = [];
	const server = http.createServer((req, res) => {
		// accumulate the body too — form probes must be asserted on the wire
		/** @type {Buffer[]} */
		const chunks = [];
		req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
		req.on("end", () => {
			const headers = [];
			for (let i = 0; i < req.rawHeaders.length; i += 2) {
				headers.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
			}
			received.push(`${req.method} ${req.url}\r\n${headers.join("\r\n")}`);
			receivedBodies.push(Buffer.concat(chunks).toString("latin1"));
			res.writeHead(200, { "content-type": "text/plain" });
			res.end("pong");
		});
	});
	return {
		received,
		receivedBodies,
		listen: () =>
			new Promise((resolve) => {
				server.listen(0, "127.0.0.1", () => {
					resolve(/** @type {any} */ (server.address()).port);
				});
			}),
		close: () => new Promise((resolve) => server.close(resolve)),
	};
}

/** b64 of a raw GET request to host:port. @param {number} port */
function rawGet(port, path = "/ping") {
	return Buffer.from(
		`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`,
		"latin1",
	).toString("base64");
}

/**
 * Seeds a POST baseline with two urlencoded body parameters.
 * @param {import("better-sqlite3").Database} db
 * @param {number} port
 * @param {string} [body]
 * @returns {number}
 */
function seedPostFlow(db, port, body = "uid=admin&passw=wrong") {
	const id = createFlow(db, {
		source: "proxy",
		scheme: "http",
		host: "127.0.0.1",
		port,
		method: "POST",
		target: "/doLogin",
		reqHead: Buffer.from(
			`POST /doLogin HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/x-www-form-urlencoded\r\n\r\n`,
			"latin1",
		),
		reqBody: {
			inline: Buffer.from(body, "latin1"),
			ref: null,
			len: Buffer.byteLength(body),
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

/**
 * Seeds a GET login page whose response declares the real POST form.
 * @param {import("better-sqlite3").Database} db
 * @param {number} port
 * @returns {number}
 */
function seedLoginFormFlow(db, port) {
	const html = Buffer.from(
		`<html><form action="/doLogin" method="post">
			<input name="uid" value=""><input type="password" name="passw">
			<input type="submit" name="btnSubmit" value="Login">
		</form></html>`,
		"latin1",
	);
	const id = createFlow(db, {
		source: "proxy",
		scheme: "http",
		host: "127.0.0.1",
		port,
		method: "GET",
		target: "/login.jsp",
		reqHead: Buffer.from(
			`GET /login.jsp HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`,
			"latin1",
		),
		reqBody: { inline: null, ref: null, len: 0, seen: null, truncated: 0 },
		inScope: true,
	});
	finishFlow(db, id, {
		status: 200,
		resHead: Buffer.from(
			"HTTP/1.1 200 OK\r\nContent-Type: text/html\r\n\r\n",
			"latin1",
		),
		resBody: {
			inline: html,
			ref: null,
			len: html.length,
			seen: null,
			truncated: 0,
		},
		resContentType: "text/html",
	});
	return id;
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {any} chat
 */
function makeApp(db, chat) {
	return createApiApp({ db, chat });
}

/** Creates a session via the API. @param {any} app @returns {Promise<number>} */
async function setupSession(app) {
	const created = await app.inject({
		method: "POST",
		url: "/v1/chat/sessions",
		payload: {},
	});
	return created.json().session.id;
}

/**
 * Polls until a confirmation parks (the turn blocks on the user).
 * @param {ChatManager} chat
 * @param {number} sessionId
 */
async function waitForConfirmation(chat, sessionId) {
	let pending = chat.listConfirmations(sessionId);
	for (let i = 0; i < 40 && pending.length === 0; i++) {
		await new Promise((r) => setTimeout(r, 25));
		pending = chat.listConfirmations(sessionId);
	}
	return pending;
}

describe("agent/guard.js (M11 gate)", () => {
	const raw = Buffer.from("GET /ping HTTP/1.1\r\nHost: x\r\n\r\n");
	const hash = hashConfirmedRequest(raw);

	it("hashConfirmedRequest is stable and content-bound", () => {
		expect(hashConfirmedRequest(raw)).toBe(hash);
		expect(
			hashConfirmedRequest(Buffer.from("GET /other HTTP/1.1\r\n\r\n")),
		).not.toBe(hash);
	});

	it("passes in write mode within budget with a matching hash", () => {
		expect(
			assertWriteAllowed({
				mode: "write",
				writeUsed: 3,
				writeLimit: 20,
				confirmedHash: hash,
				presentedHash: hash,
			}),
		).toBe(hash);
	});

	it("refuses read-only sessions", () => {
		expect(() =>
			assertWriteAllowed({
				mode: "readonly",
				writeUsed: 0,
				writeLimit: 20,
				confirmedHash: hash,
				presentedHash: hash,
			}),
		).toThrow(/read-only/);
	});

	it("refuses a spent budget", () => {
		expect(() =>
			assertWriteAllowed({
				mode: "write",
				writeUsed: 20,
				writeLimit: 20,
				confirmedHash: hash,
				presentedHash: hash,
			}),
		).toThrow(/budget/);
	});

	it("refuses a hash mismatch — the engine sends exactly what was shown", () => {
		expect(() =>
			assertWriteAllowed({
				mode: "write",
				writeUsed: 0,
				writeLimit: 20,
				confirmedHash: hash,
				presentedHash: "deadbeef",
			}),
		).toThrow(/match/);
	});
});

describe("M11 write flow (send_request via the chat)", () => {
	it("read-only sessions never see the send_request tool", async () => {
		const db = openDb(":memory:");
		const provider = fakeProvider([{ toolCalls: [] }, { text: "done" }]);
		const chat = new ChatManager({ db, provider });
		const app = makeApp(db, chat);
		const sessionId = await setupSession(app);
		await chat.sendMessage(sessionId, { content: "q" });
		const names = provider.offered[0].map((/** @type {any} */ t) => t.name);
		expect(names).toContain("search_history");
		expect(names).not.toContain("send_request");
	});

	it("approved write: pauses, sends the confirmed bytes, audits the hash", async () => {
		const db = openDb(":memory:");
		addScopeRule(db, { kind: "include", hostRegex: ".*" });
		const target = makeTargetServer();
		const port = await target.listen();
		const provider = fakeProvider([
			{
				toolCalls: [
					{
						id: "w1",
						name: "send_request",
						input: { request_b64: rawGet(port), scheme: "http", port },
					},
				],
			},
			{ text: "sent" },
		]);
		const chat = new ChatManager({ db, provider });
		const app = makeApp(db, chat);
		const sessionId = await setupSession(app);
		// flip the session into write mode via the API
		const modeRes = await app.inject({
			method: "PUT",
			url: `/v1/chat/sessions/${sessionId}/mode`,
			payload: { mode: "write" },
		});
		expect(modeRes.statusCode).toBe(200);

		// start the turn — it must PARK on the confirmation
		const turn = chat.sendMessage(sessionId, { content: "send it" });
		const pending = await waitForConfirmation(chat, sessionId);
		expect(pending).toHaveLength(1);

		// approve it through the decision endpoint
		const decision = await app.inject({
			method: "POST",
			url: `/v1/chat/confirmations/${pending[0].id}/decision`,
			payload: { approved: true },
		});
		expect(decision.statusCode).toBe(200);

		const result = await turn;
		expect(result.toolCalls.map((c) => c.name)).toContain("send_request");

		// the target server received the confirmed request line + host
		expect(target.received).toHaveLength(1);
		expect(target.received[0]).toContain("GET /ping");
		expect(target.received[0]).toContain("Host: 127.0.0.1:");

		// the audit trail carries the confirmed hash + budget counted
		const entries = listAuditEntries(db, 30).filter((e) =>
			e.action.startsWith("chat-write"),
		);
		expect(entries.map((e) => e.action)).toEqual([
			"chat-write-sent",
			"chat-write-approved",
		]);
		expect(
			entries.find((e) => e.action === "chat-write-approved")?.confirmed_hash,
		).toBe(hashConfirmedRequest(Buffer.from(rawGet(port), "base64")));
		const session = /** @type {any} */ (
			db
				.prepare("SELECT write_used FROM chat_session WHERE id = ?")
				.get(sessionId)
		);
		expect(session.write_used).toBe(1);
	}, 15000);

	it("denied write: the tool reports denial and nothing is sent", async () => {
		const db = openDb(":memory:");
		addScopeRule(db, { kind: "include", hostRegex: ".*" });
		const target = makeTargetServer();
		const port = await target.listen();
		const provider = fakeProvider([
			{
				toolCalls: [
					{
						id: "w1",
						name: "send_request",
						input: { request_b64: rawGet(port), scheme: "http", port },
					},
				],
			},
			{ text: "understood, not sending" },
		]);
		const chat = new ChatManager({ db, provider });
		const app = makeApp(db, chat);
		const sessionId = await setupSession(app);
		await app.inject({
			method: "PUT",
			url: `/v1/chat/sessions/${sessionId}/mode`,
			payload: { mode: "write" },
		});
		const turn = chat.sendMessage(sessionId, { content: "send it" });
		const pending = await waitForConfirmation(chat, sessionId);
		expect(pending).toHaveLength(1);
		await app.inject({
			method: "POST",
			url: `/v1/chat/confirmations/${pending[0].id}/decision`,
			payload: { approved: false },
		});
		await turn;
		expect(target.received).toHaveLength(0);
		const denied = listAuditEntries(db, 20).find(
			(e) => e.action === "chat-write-denied",
		);
		expect(denied).toBeDefined();
	}, 15000);

	it("a spent write budget refuses the send before any confirmation", async () => {
		const db = openDb(":memory:");
		addScopeRule(db, { kind: "include", hostRegex: ".*" });
		const target = makeTargetServer();
		const port = await target.listen();
		const provider = fakeProvider([
			{
				toolCalls: [
					{
						id: "w1",
						name: "send_request",
						input: { request_b64: rawGet(port), scheme: "http", port },
					},
				],
			},
			{ text: "done" },
		]);
		const chat = new ChatManager({ db, provider });
		const app = makeApp(db, chat);
		const sessionId = await setupSession(app);
		await app.inject({
			method: "PUT",
			url: `/v1/chat/sessions/${sessionId}/mode`,
			payload: { mode: "write" },
		});
		db.prepare("UPDATE chat_session SET write_used = write_limit").run();
		const result = await chat.sendMessage(sessionId, { content: "send it" });
		void result;
		expect(target.received).toHaveLength(0);
		const refused = listAuditEntries(db, 20).find(
			(e) => e.action === "chat-write-refused",
		);
		expect(refused?.result_summary).toContain("budget");
	});

	it("aborting the turn auto-denies the parked confirmation — a stale card never sends", async () => {
		const db = openDb(":memory:");
		addScopeRule(db, { kind: "include", hostRegex: ".*" });
		const target = makeTargetServer();
		const port = await target.listen();
		const provider = fakeProvider([
			{
				toolCalls: [
					{
						id: "w1",
						name: "send_request",
						input: { request_b64: rawGet(port), scheme: "http", port },
					},
				],
			},
			{ text: "done" },
		]);
		const chat = new ChatManager({ db, provider });
		const app = makeApp(db, chat);
		const sessionId = await setupSession(app);
		await app.inject({
			method: "PUT",
			url: `/v1/chat/sessions/${sessionId}/mode`,
			payload: { mode: "write" },
		});
		const controller = new AbortController();
		const turn = chat.sendMessage(
			sessionId,
			{ content: "send it" },
			{ signal: controller.signal },
		);
		const pending = await waitForConfirmation(chat, sessionId);
		expect(pending).toHaveLength(1);
		// the user presses Stop while the card is up
		controller.abort();
		await turn;
		expect(target.received).toHaveLength(0);
		// approving the stale card afterwards must be a no-op
		const stale = await app.inject({
			method: "POST",
			url: `/v1/chat/confirmations/${pending[0].id}/decision`,
			payload: { approved: true },
		});
		expect(stale.statusCode).toBe(404);
		await new Promise((r) => setTimeout(r, 50));
		expect(target.received).toHaveLength(0);
		expect(
			listAuditEntries(db, 20).some((e) => e.action === "chat-write-sent"),
		).toBe(false);
	}, 15000);

	it("flipping back to read-only while the card is up cancels an approval", async () => {
		const db = openDb(":memory:");
		addScopeRule(db, { kind: "include", hostRegex: ".*" });
		const target = makeTargetServer();
		const port = await target.listen();
		const provider = fakeProvider([
			{
				toolCalls: [
					{
						id: "w1",
						name: "send_request",
						input: { request_b64: rawGet(port), scheme: "http", port },
					},
				],
			},
			{ text: "understood" },
		]);
		const chat = new ChatManager({ db, provider });
		const app = makeApp(db, chat);
		const sessionId = await setupSession(app);
		await app.inject({
			method: "PUT",
			url: `/v1/chat/sessions/${sessionId}/mode`,
			payload: { mode: "write" },
		});
		const turn = chat.sendMessage(sessionId, { content: "send it" });
		const pending = await waitForConfirmation(chat, sessionId);
		expect(pending).toHaveLength(1);
		// the user leaves write mode, THEN approves the still-visible card
		await app.inject({
			method: "PUT",
			url: `/v1/chat/sessions/${sessionId}/mode`,
			payload: { mode: "readonly" },
		});
		await app.inject({
			method: "POST",
			url: `/v1/chat/confirmations/${pending[0].id}/decision`,
			payload: { approved: true },
		});
		await turn;
		expect(target.received).toHaveLength(0);
		const refused = listAuditEntries(db, 20).find(
			(e) => e.action === "chat-write-refused",
		);
		expect(refused?.result_summary).toContain("write mode");
		expect(
			listAuditEntries(db, 20).some((e) => e.action === "chat-write-sent"),
		).toBe(false);
	}, 15000);

	it("a send failure after approval is audited and reported as a tool error", async () => {
		const db = openDb(":memory:");
		addScopeRule(db, { kind: "include", hostRegex: ".*" });
		const provider = fakeProvider([
			{
				toolCalls: [
					{
						id: "w1",
						name: "send_request",
						input: { request_b64: rawGet(1), scheme: "http", port: 1 },
					},
				],
			},
			{ text: "the send failed" },
		]);
		const chat = new ChatManager({
			db,
			provider,
			// the sender throws — e.g. the ADR-9 tier-2 block or a dead target
			sendRawImpl: async () => {
				throw new Error("out-of-scope target 127.0.0.1:1/ping");
			},
		});
		const app = makeApp(db, chat);
		const sessionId = await setupSession(app);
		await app.inject({
			method: "PUT",
			url: `/v1/chat/sessions/${sessionId}/mode`,
			payload: { mode: "write" },
		});
		const turn = chat.sendMessage(sessionId, { content: "send it" });
		const pending = await waitForConfirmation(chat, sessionId);
		await app.inject({
			method: "POST",
			url: `/v1/chat/confirmations/${pending[0].id}/decision`,
			payload: { approved: true },
		});
		const result = await turn;
		expect(result.toolCalls).toHaveLength(1);
		expect(result.toolCalls[0].bytes).toBeGreaterThan(0);
		const failed = listAuditEntries(db, 20).find(
			(e) => e.action === "chat-write-failed",
		);
		expect(failed).toBeDefined();
		expect(failed?.result_summary).toContain("out-of-scope");
		// a failed send must not spend the write budget
		const session = /** @type {any} */ (
			db
				.prepare("SELECT write_used FROM chat_session WHERE id = ?")
				.get(sessionId)
		);
		expect(session.write_used).toBe(0);
	}, 15000);

	it("flow_baseline set_form rebuilds the captured HTML form's POST request", async () => {
		const db = openDb(":memory:");
		addScopeRule(db, { kind: "include", hostRegex: ".*" });
		const target = makeTargetServer();
		const port = await target.listen();
		const baselineId = seedLoginFormFlow(db, port);
		const provider = fakeProvider([
			{
				toolCalls: [
					{
						id: "form1",
						name: "send_request",
						input: {
							mode: "flow_baseline",
							flow_id: baselineId,
							mutation: {
								op: "set_form",
								action: "/doLogin",
								values: { uid: "admin'" },
							},
						},
					},
				],
			},
			{ text: "sent the real form" },
		]);
		const chat = new ChatManager({ db, provider });
		const app = makeApp(db, chat);
		const sessionId = await setupSession(app);
		await app.inject({
			method: "PUT",
			url: `/v1/chat/sessions/${sessionId}/mode`,
			payload: { mode: "write" },
		});
		const turn = chat.sendMessage(sessionId, { content: "test login" });
		const pending = await waitForConfirmation(chat, sessionId);
		expect(pending).toHaveLength(1);
		expect(pending[0].preview.requestLine).toBe("POST /doLogin HTTP/1.1");
		expect(pending[0].preview.scheme).toBe("http");
		expect(pending[0].preview.port).toBe(port);
		await app.inject({
			method: "POST",
			url: `/v1/chat/confirmations/${pending[0].id}/decision`,
			payload: { approved: true },
		});
		await turn;
		expect(target.received).toHaveLength(1);
		expect(target.received[0]).toContain("POST /doLogin");
		expect(target.received[0]).toContain(
			"Content-Type: application/x-www-form-urlencoded",
		);
		expect(target.receivedBodies[0]).toBe(
			"uid=admin%27&passw=&btnSubmit=Login",
		);
		const session = /** @type {any} */ (
			db
				.prepare("SELECT write_used FROM chat_session WHERE id = ?")
				.get(sessionId)
		);
		expect(session.write_used).toBe(1);
	}, 15000);

	it("flow_baseline set_point mutates one recorded body value in place", async () => {
		const db = openDb(":memory:");
		addScopeRule(db, { kind: "include", hostRegex: ".*" });
		const target = makeTargetServer();
		const port = await target.listen();
		const baselineId = seedPostFlow(db, port);
		const provider = fakeProvider([
			{
				toolCalls: [
					{
						id: "point1",
						name: "send_request",
						input: {
							mode: "flow_baseline",
							flow_id: baselineId,
							mutation: {
								op: "set_point",
								point_id: "body.uid",
								value: "admin'",
							},
						},
					},
				],
			},
			{ text: "sent one mutated point" },
		]);
		const chat = new ChatManager({ db, provider });
		const app = makeApp(db, chat);
		const sessionId = await setupSession(app);
		await app.inject({
			method: "PUT",
			url: `/v1/chat/sessions/${sessionId}/mode`,
			payload: { mode: "write" },
		});
		const turn = chat.sendMessage(sessionId, { content: "test the point" });
		const pending = await waitForConfirmation(chat, sessionId);
		expect(pending).toHaveLength(1);
		expect(pending[0].preview.requestLine).toBe("POST /doLogin HTTP/1.1");
		expect(pending[0].preview.scheme).toBe("http");
		expect(pending[0].preview.port).toBe(port);
		await app.inject({
			method: "POST",
			url: `/v1/chat/confirmations/${pending[0].id}/decision`,
			payload: { approved: true },
		});
		await turn;
		expect(target.received).toHaveLength(1);
		expect(target.received[0]).toContain("POST /doLogin");
		expect(target.receivedBodies[0]).toBe("uid=admin%27&passw=wrong");
		const session = /** @type {any} */ (
			db
				.prepare("SELECT write_used FROM chat_session WHERE id = ?")
				.get(sessionId)
		);
		expect(session.write_used).toBe(1);
	}, 15000);
});
