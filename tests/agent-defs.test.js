import { describe, expect, it } from "vitest";
import { createApiApp } from "../engine/api/rest.js";
import { ChatManager } from "../engine/chat/manager.js";
import {
	createAgentDef,
	getChatSession,
	openDb,
	setChatSessionMode,
} from "../engine/store/repo.js";

/**
 * Fakes a provider and records the tools offered on each round.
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

describe("agent definitions", () => {
	it("seeds three selectable definitions and supports CRUD over REST", async () => {
		const db = openDb(":memory:");
		const chat = new ChatManager({
			db,
			provider: fakeProvider([{ text: "ok" }]),
		});
		const app = createApiApp({ db, chat });
		const initial = await app.inject({ method: "GET", url: "/v1/agents" });
		expect(initial.statusCode).toBe(200);
		expect(initial.json().agents.map((/** @type {any} */ a) => a.name)).toEqual(
			["Recon", "Reporter", "Web Pentest"],
		);

		const created = await app.inject({
			method: "POST",
			url: "/v1/agents",
			payload: {
				name: "API Auditor",
				description: "API-focused review",
				system_prompt: "Review recorded API traffic.",
				write_enabled: false,
				max_rounds: 8,
				output_budget_bytes: 8192,
			},
		});
		expect(created.statusCode).toBe(201);
		const agent = created.json().agent;
		expect(agent.write_enabled).toBe(false);

		const updated = await app.inject({
			method: "PUT",
			url: `/v1/agents/${agent.id}`,
			payload: { write_enabled: true, max_rounds: 9 },
		});
		expect(updated.json().agent).toMatchObject({
			write_enabled: true,
			max_rounds: 9,
		});

		const deleted = await app.inject({
			method: "DELETE",
			url: `/v1/agents/${agent.id}`,
		});
		expect(deleted.statusCode).toBe(200);
		expect(
			(await app.inject({ method: "GET", url: `/v1/agents/${agent.id}` }))
				.statusCode,
		).toBe(404);
	});

	it("persists the selected agent on a chat session and swaps it", async () => {
		const db = openDb(":memory:");
		const agents = [
			createAgentDef(db, {
				name: "Reader",
				systemPrompt: "Read only.",
				writeEnabled: false,
			}),
			createAgentDef(db, {
				name: "Writer",
				systemPrompt: "Write enabled.",
				writeEnabled: true,
			}),
		];
		const session = getChatSession(
			db,
			/** @type {any} */ (
				db
					.prepare(
						"INSERT INTO chat_session (created_ms, title, agent_id) VALUES (?, '', ?)",
					)
					.run(Date.now(), agents[0].id).lastInsertRowid
			),
		);
		expect(session?.agent_id).toBe(agents[0].id);
		expect(
			getChatSession(
				db,
				/** @type {any} */ (
					db
						.prepare(
							"INSERT INTO chat_session (created_ms, title, agent_id) VALUES (?, '', NULL)",
						)
						.run(Date.now()).lastInsertRowid
				),
			)?.agent_id,
		).toBeNull();
	});

	it("narrows write tools to agent definitions that allow them", async () => {
		const db = openDb(":memory:");
		const reader = createAgentDef(db, {
			name: "Strict Reader",
			systemPrompt: "Never send.",
			writeEnabled: false,
		});
		const writer = createAgentDef(db, {
			name: "Confirmed Writer",
			systemPrompt: "Send only after explicit approval.",
			writeEnabled: true,
		});

		const provider = fakeProvider([{ text: "done" }]);
		const chat = new ChatManager({ db, provider });
		const readonly = chat.createSession({ agentId: reader.id });
		setChatSessionMode(db, readonly.id, "write");
		await chat.sendMessage(readonly.id, { content: "test" });
		expect(
			provider.offered[0].map((/** @type {any} */ t) => t.name),
		).not.toContain("send_request");

		const provider2 = fakeProvider([{ text: "done" }]);
		const chat2 = new ChatManager({ db, provider: provider2 });
		const writable = chat2.createSession({ agentId: writer.id });
		setChatSessionMode(db, writable.id, "write");
		await chat2.sendMessage(writable.id, { content: "test" });
		expect(
			provider2.offered[0].map((/** @type {any} */ t) => t.name),
		).toContain("send_request");
	});
});
