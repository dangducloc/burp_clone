import http from "node:http";
import { describe, expect, it } from "vitest";
import { createApiApp } from "../engine/api/rest.js";
import { ChatManager } from "../engine/chat/manager.js";
import { runGetScanPlan } from "../engine/chat/scan.js";
import {
	addScopeRule,
	createFlow,
	finishFlow,
	openDb,
} from "../engine/store/repo.js";

/**
 * Fakes a provider from a step script; records the tools it was offered.
 * @param {Array<{ text?: string, toolCalls?: Array<{ id: string, name: string, input: unknown }> }>} steps
 */
function fakeProvider(steps) {
	let i = 0;
	/** @type {any[][]} */
	const offered = [];
	return {
		id: "fake",
		model: "fake-model",
		offered,
		/** @param {{ tools: any[] }} _req */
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
 * Local target that records request lines and bodies.
 * @returns {{ received: string[], bodies: string[], listen: () => Promise<number>, close: () => Promise<unknown> }}
 */
function makeTargetServer() {
	/** @type {string[]} */
	const received = [];
	/** @type {string[]} */
	const bodies = [];
	const server = http.createServer((req, res) => {
		/** @type {Buffer[]} */
		const chunks = [];
		req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
		req.on("end", () => {
			const headers = [];
			for (let i = 0; i < req.rawHeaders.length; i += 2) {
				headers.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
			}
			received.push(`${req.method} ${req.url}\r\n${headers.join("\r\n")}`);
			bodies.push(Buffer.concat(chunks).toString("latin1"));
			res.writeHead(200, { "content-type": "text/plain" });
			res.end("pong");
		});
	});
	return {
		received,
		bodies,
		listen: () =>
			new Promise((resolve) => {
				server.listen(0, "127.0.0.1", () => {
					resolve(/** @type {any} */ (server.address()).port);
				});
			}),
		close: () => new Promise((resolve) => server.close(resolve)),
	};
}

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

describe("send_request set_plan_step", () => {
	it("sends one exact planned scanner step after confirmation", async () => {
		const db = openDb(":memory:");
		addScopeRule(db, { kind: "include", hostRegex: ".*" });
		const target = makeTargetServer();
		const port = await target.listen();
		const id = seedPostFlow(db, {
			reqHead: Buffer.from(
				`POST /doLogin HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/x-www-form-urlencoded\r\n\r\n`,
				"latin1",
			),
		});
		const plan = JSON.parse(
			runGetScanPlan(
				{ db, blobStore: null },
				{
					flow_id: id,
					checks: ["sqli-error"],
					points: ["body.uid"],
				},
			),
		);
		expect(plan.error).toBeUndefined();
		const step = plan.steps[0];
		const provider = fakeProvider([
			{
				toolCalls: [
					{
						id: "scan-step",
						name: "send_request",
						input: {
							mode: "flow_baseline",
							flow_id: id,
							mutation: {
								op: "set_plan_step",
								plan_hash: plan.hash,
								seq: step.seq,
							},
						},
					},
				],
			},
			{ text: "sent the planned step" },
		]);
		const chat = new ChatManager({ db, provider });
		const app = createApiApp({ db, chat });
		const created = await app.inject({
			method: "POST",
			url: "/v1/chat/sessions",
			payload: {},
		});
		const sessionId = created.json().session.id;
		await app.inject({
			method: "PUT",
			url: `/v1/chat/sessions/${sessionId}/mode`,
			payload: { mode: "write" },
		});
		const turn = chat.sendMessage(sessionId, { content: "run one scan step" });
		let pending = chat.listConfirmations(sessionId);
		for (let i = 0; i < 40 && pending.length === 0; i++) {
			await new Promise((resolve) => setTimeout(resolve, 25));
			pending = chat.listConfirmations(sessionId);
		}
		expect(pending).toHaveLength(1);
		expect(pending[0].preview.requestLine).toBe("POST /doLogin HTTP/1.1");
		await app.inject({
			method: "POST",
			url: `/v1/chat/confirmations/${pending[0].id}/decision`,
			payload: { approved: true },
		});
		await turn;
		expect(target.received).toHaveLength(1);
		expect(target.received[0]).toContain("POST /doLogin");
		expect(target.bodies[0]).toBe(`uid=${step.payload}&passw=wrong`);
	}, 15000);

	it("refuses a plan step whose hash no longer matches the baseline", async () => {
		const db = openDb(":memory:");
		addScopeRule(db, { kind: "include", hostRegex: ".*" });
		const id = seedPostFlow(db);
		const plan = JSON.parse(
			runGetScanPlan(
				{ db, blobStore: null },
				{
					flow_id: id,
					checks: ["sqli-error"],
					points: ["body.uid"],
				},
			),
		);
		// Changing the plan selection invalidates the remembered hash.
		runGetScanPlan({ db, blobStore: null }, { flow_id: id });
		const provider = fakeProvider([{ toolCalls: [] }, { text: "refused" }]);
		const chat = new ChatManager({ db, provider });
		const app = createApiApp({ db, chat });
		const created = await app.inject({
			method: "POST",
			url: "/v1/chat/sessions",
			payload: {},
		});
		const sessionId = created.json().session.id;
		await app.inject({
			method: "PUT",
			url: `/v1/chat/sessions/${sessionId}/mode`,
			payload: { mode: "write" },
		});
		const result = await chat.sendMessage(sessionId, {
			content: "run stale plan",
		});
		expect(
			result.toolCalls.some(
				(/** @type {any} */ call) => call.name === "send_request",
			),
		).toBe(false);
		expect(plan.hash).toMatch(/^[0-9a-f]{64}$/);
	});
});
