import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createApiApp } from "../engine/api/rest.js";
import { ChatError, ChatManager } from "../engine/chat/manager.js";
import { importHar } from "../engine/import/har.js";
import { listAuditEntries, openDb } from "../engine/store/repo.js";

const FIXTURE = readFileSync(
	join(import.meta.dirname, "har", "juice-shop-sample.har"),
	"utf8",
);

/**
 * Builds a scripted provider (same contract as agent/loop tests). Records
 * the message lists it receives so tests can assert on the conversation
 * the manager assembled.
 * @param {Array<{
 *   text?: string,
 *   deltas?: string[],
 *   toolCalls?: Array<{ id: string, name: string, input: unknown }>,
 * }>} steps
 */
function fakeProvider(steps) {
	let i = 0;
	/** @type {object[][]} */
	const requests = [];
	return {
		id: "fake",
		model: "fake-model",
		requests,
		/** @param {any} req @returns {Promise<any>} */
		async respond({ messages, onDelta }) {
			requests.push(messages);
			const step = steps[Math.min(i, steps.length - 1)];
			i++;
			for (const d of step.deltas ?? []) onDelta?.(d);
			return {
				text: step.text ?? "",
				toolCalls: step.toolCalls ?? [],
				usage: { promptTokens: 7, completionTokens: 3 },
			};
		},
	};
}

const TOOL_STEPS = [
	{ toolCalls: [{ id: "c1", name: "search_history", input: { query: "x" } }] },
	{ text: "final answer", deltas: ["final ", "answer"] },
];

/**
 * @param {Array<{ text?: string, deltas?: string[], toolCalls?: Array<{ id: string, name: string, input: unknown }> }>} steps
 */
function appWithChat(steps) {
	const db = openDb(":memory:");
	const chat = new ChatManager({ db, provider: fakeProvider(steps) });
	return { a: createApiApp({ db, chat }), db };
}
/** @param {string} payload @returns {Array<{ event: string, data: any }>} */
function parseSse(payload) {
	return payload
		.split("\n\n")
		.filter((block) => block.trim() !== "")
		.map((block) => {
			const event = block
				.split("\n")
				.find((l) => l.startsWith("event: "))
				?.slice("event: ".length);
			const data = block
				.split("\n")
				.find((l) => l.startsWith("data: "))
				?.slice("data: ".length);
			return {
				event: event ?? "",
				data: data === undefined ? null : JSON.parse(data),
			};
		});
}

describe("REST /v1/chat", () => {
	it("streams a run as SSE, persists messages and audits tool calls", async () => {
		const { a, db } = appWithChat(TOOL_STEPS);
		await a.inject({
			method: "POST",
			url: "/v1/chat/sessions",
			payload: { title: "test" },
		});
		const res = await a.inject({
			method: "POST",
			url: "/v1/chat/sessions/1/messages",
			payload: { content: "what happened?" },
		});
		expect(res.statusCode).toBe(200);
		expect(res.headers["content-type"]).toContain("text/event-stream");
		const events = parseSse(res.payload);
		expect(events.map((e) => e.event)).toEqual([
			"start",
			"round",
			"tool-call",
			"tool-result",
			"round",
			"delta",
			"delta",
			"done",
		]);
		const done = events[events.length - 1].data;
		expect(done.messageId).toBe(2);
		expect(done.usage).toEqual({ promptTokens: 14, completionTokens: 6 });
		expect(done.toolCalls).toHaveLength(1);
		expect(done.toolCalls[0].bytes).toBeGreaterThan(0);

		const stored = (
			await a.inject({ method: "GET", url: "/v1/chat/sessions/1" })
		).json();
		expect(stored.messages).toHaveLength(2);
		expect(stored.messages[0]).toMatchObject({
			role: "user",
			content: "what happened?",
		});
		expect(stored.messages[1]).toMatchObject({
			role: "assistant",
			content: "final answer",
		});
		expect(stored.messages[1].tool_calls[0]).toMatchObject({
			name: "search_history",
		});

		const audit = listAuditEntries(db, 10);
		const actions = audit.map((e) => e.action);
		expect(actions).toContain("chat-message");
		expect(actions).toContain("chat-tool");
		const toolAudit = audit.find((e) => e.action === "chat-tool");
		expect(toolAudit?.actor).toBe("agent");
	});

	it("exposes the provider descriptor without any key material", async () => {
		const { a } = appWithChat(TOOL_STEPS);
		const res = await a.inject({ method: "GET", url: "/v1/chat/provider" });
		expect(res.json()).toEqual({
			configured: true,
			id: "fake",
			model: "fake-model",
		});
	});

	it("answers 503 when no provider is configured", async () => {
		const db = openDb(":memory:");
		const chat = new ChatManager({ db, makeProvider: () => null });
		const a = createApiApp({ db, chat });
		await a.inject({ method: "POST", url: "/v1/chat/sessions" });
		const res = await a.inject({
			method: "POST",
			url: "/v1/chat/sessions/1/messages",
			payload: { content: "q" },
		});
		expect(res.statusCode).toBe(503);
		expect(res.json().error).toBe("llm-not-configured");
		const desc = await a.inject({ method: "GET", url: "/v1/chat/provider" });
		expect(desc.json()).toEqual({ configured: false });
	});

	it("answers 404 as JSON (before the SSE hijack) for missing sessions", async () => {
		const { a } = appWithChat(TOOL_STEPS);
		const res = await a.inject({
			method: "POST",
			url: "/v1/chat/sessions/99/messages",
			payload: { content: "q" },
		});
		expect(res.statusCode).toBe(404);
		expect(res.json().error).toBe("not-found");
	});

	it("validates the message body", async () => {
		const { a } = appWithChat(TOOL_STEPS);
		await a.inject({ method: "POST", url: "/v1/chat/sessions" });
		const empty = await a.inject({
			method: "POST",
			url: "/v1/chat/sessions/1/messages",
			payload: { content: "" },
		});
		expect(empty.statusCode).toBe(400);
		expect(empty.json().error).toBe("invalid-request");
		const tooManyPins = await a.inject({
			method: "POST",
			url: "/v1/chat/sessions/1/messages",
			payload: {
				content: "q",
				pinned_flow_ids: [1, 2, 3, 4, 5, 6],
			},
		});
		expect(tooManyPins.statusCode).toBe(400);
	});

	it("deletes sessions and their messages cascade", async () => {
		const { a } = appWithChat(TOOL_STEPS);
		await a.inject({ method: "POST", url: "/v1/chat/sessions" });
		const del = await a.inject({
			method: "DELETE",
			url: "/v1/chat/sessions/1",
		});
		expect(del.statusCode).toBe(200);
		const gone = await a.inject({
			method: "GET",
			url: "/v1/chat/sessions/1",
		});
		expect(gone.statusCode).toBe(404);
	});

	it("maps pinned_flow_ids to real context and audits each pin", async () => {
		const db = openDb(":memory:");
		importHar(db, null, FIXTURE);
		const provider = fakeProvider(TOOL_STEPS);
		const chat = new ChatManager({ db, provider });
		const a = createApiApp({ db, chat });
		await a.inject({ method: "POST", url: "/v1/chat/sessions" });
		const res = await a.inject({
			method: "POST",
			url: "/v1/chat/sessions/1/messages",
			payload: { content: "q", pinned_flow_ids: [1] },
		});
		expect(res.statusCode).toBe(200);
		// the pinned flow reached the provider as untrusted context
		const lastRequest = provider.requests[provider.requests.length - 1];
		const pinMessage = /** @type {any} */ (
			lastRequest.find(
				(/** @type {any} */ m) =>
					m.role === "user" && String(m.content).includes("pinned by the user"),
			)
		);
		expect(pinMessage).toBeDefined();
		expect(pinMessage.content).toContain("<untrusted_http_data>");
		// and the read was audited as a user-initiated pin
		const pins = listAuditEntries(db, 10).filter(
			(e) => e.action === "chat-pin",
		);
		expect(pins).toHaveLength(1);
		expect(pins[0].actor).toBe("user");
		expect(pins[0].flow_id).toBe(1);
	});
});

describe("chat provider + model selection", () => {
	/** Manager + app with injectable catalog/binder/availability (no network). */
	function appWithProviderSwitch() {
		const db = openDb(":memory:");
		const chat = new ChatManager({
			db,
			provider: fakeProvider([{ text: "ok" }]),
			listProviderModels: async (kind) =>
				kind === "local"
					? ["qwen3:8b", "llama3.1:8b"]
					: ["moonshotai/kimi-k2.6", "z-ai/glm-5.3-flash"],
			bindProvider: (kind, modelId) => ({
				id: kind,
				model: modelId,
				respond: async () => ({
					text: "",
					toolCalls: [],
					usage: { promptTokens: 0, completionTokens: 0 },
				}),
			}),
			providerAvailability: () => ({
				nim: true,
				local: true,
				cloudflare: false,
			}),
		});
		return { a: createApiApp({ db, chat }), db };
	}

	it("reports the current provider and per-kind availability", async () => {
		const { a } = appWithProviderSwitch();
		const res = await a.inject({ method: "GET", url: "/v1/chat/providers" });
		expect(res.statusCode).toBe(200);
		// current is the injected fake provider — only shape matters here
		expect(res.json().current.configured).toBe(true);
		expect(res.json().available).toEqual({
			nim: true,
			local: true,
			cloudflare: false,
		});
	});

	it("lists a catalog per provider kind", async () => {
		const { a } = appWithProviderSwitch();
		const nim = await a.inject({
			method: "GET",
			url: "/v1/chat/models?provider=nim",
		});
		expect(nim.json()).toEqual({
			provider: "nim",
			models: ["moonshotai/kimi-k2.6", "z-ai/glm-5.3-flash"],
		});
		const local = await a.inject({
			method: "GET",
			url: "/v1/chat/models?provider=local",
		});
		expect(local.json()).toEqual({
			provider: "local",
			models: ["llama3.1:8b", "qwen3:8b"],
		});
	});

	it("switches provider and model together, reports and audits it", async () => {
		const { a, db } = appWithProviderSwitch();
		const res = await a.inject({
			method: "PUT",
			url: "/v1/chat/model",
			payload: { provider: "local", model: "qwen3:8b" },
		});
		expect(res.statusCode).toBe(200);
		expect(res.json().provider).toMatchObject({
			configured: true,
			id: "local",
			model: "qwen3:8b",
		});
		const sets = listAuditEntries(db, 10).filter(
			(e) => e.action === "chat-model-set",
		);
		expect(sets).toHaveLength(1);
		expect(sets[0].actor).toBe("user");
		expect(JSON.parse(sets[0].params)).toEqual({
			provider: "local",
			model: "qwen3:8b",
		});
	});

	it("switches model only, keeping the current provider kind", async () => {
		const { a } = appWithProviderSwitch();
		const res = await a.inject({
			method: "PUT",
			url: "/v1/chat/model",
			payload: { model: "moonshotai/kimi-k2.6" },
		});
		expect(res.statusCode).toBe(200);
		// no provider in the body — the current (fake) kind is kept
		expect(res.json().provider).toMatchObject({
			id: "fake",
			model: "moonshotai/kimi-k2.6",
		});
	});

	it("rejects malformed input and surfaces binder failures as 503", async () => {
		const { a } = appWithProviderSwitch();
		const bad = await a.inject({
			method: "PUT",
			url: "/v1/chat/model",
			payload: { provider: "glowforge", model: "x" },
		});
		expect(bad.statusCode).toBe(400);
		const failing = openDb(":memory:");
		const chat = new ChatManager({
			db: failing,
			provider: fakeProvider([{ text: "ok" }]),
			bindProvider: () => {
				throw new ChatError(
					"provider-unavailable",
					"provider local is not configured",
				);
			},
		});
		const a2 = createApiApp({ db: failing, chat });
		const res = await a2.inject({
			method: "PUT",
			url: "/v1/chat/model",
			payload: { provider: "local", model: "qwen3:8b" },
		});
		expect(res.statusCode).toBe(503);
		expect(res.json().error).toBe("provider-unavailable");
	});
});
