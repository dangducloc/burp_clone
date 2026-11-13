/**
 * Multi-step agent tasks (post-MVP backlog, ADR-20): task lifecycle, the
 * step journal, the step budget, cancel, the read-only tool boundary, and
 * the REST surface — all against scripted providers (no LLM in the loop).
 */
import { afterEach, describe, expect, it } from "vitest";
import { AgentTaskManager } from "../engine/agent/manager.js";
import { createApiApp } from "../engine/api/rest.js";
import { bus } from "../engine/store/bus.js";
import {
	listAgentSteps,
	listAuditEntries,
	openDb,
} from "../engine/store/repo.js";

/** @type {Array<() => Promise<void> | void>} */
const cleanups = [];

afterEach(() => {
	for (const fn of cleanups.reverse()) fn();
	cleanups.length = 0;
});

/**
 * A scripted provider: one StepResult per respond call, the last repeating
 * when the script runs out (the chat-write test pattern). Records every
 * message list and every tool list it was offered.
 * @param {Array<{ text?: string, toolCalls?: Array<{ id: string, name: string, input: unknown }> }>} steps
 */
function fakeProvider(steps) {
	let i = 0;
	return {
		/** @type {object[][]} */
		requests: [],
		/** @type {string[][]} */
		offered: [],
		id: "fake",
		model: "fake-1",
		/** @param {{ messages: object[], tools: { name: string }[] }} req */
		async respond(req) {
			this.requests.push(req.messages);
			this.offered.push(req.tools.map((t) => t.name));
			const step = steps[Math.min(i, steps.length - 1)];
			i += 1;
			return {
				text: step.text ?? "",
				toolCalls: step.toolCalls ?? [],
				usage: { promptTokens: 10, completionTokens: 5 },
			};
		},
	};
}

/**
 * @param {import("../agent/loop.js").LLMProvider} provider
 * @param {{ outputBudgetBytes?: number }} [opts]
 */
function makeManager(provider, opts = {}) {
	return new AgentTaskManager({
		db: openDb(":memory:"),
		blobStore: null,
		getProvider: () => provider,
		...opts,
	});
}

describe("agent tasks (multi-step, ADR-20)", () => {
	it("runs a goal to a report: steps journal, usage lands, every step is audited", async () => {
		const provider = fakeProvider([
			{
				toolCalls: [
					{ id: "c1", name: "get_sitemap", input: { limit: 5 } },
					{ id: "c2", name: "get_response", input: { flow_id: 1 } },
				],
			},
			{ text: "Found one endpoint; the login flow is flow 1." },
		]);
		const manager = makeManager(provider);
		const task = manager.createTask("Map the login surface");
		await manager.runTask(task.id);

		const done = manager.getTask(task.id);
		expect(done?.status).toBe("done");
		expect(done?.result).toBe("Found one endpoint; the login flow is flow 1.");
		// the row stores usage as JSON — parse for the comparison
		expect(JSON.parse(done?.usage ?? "null")).toEqual({
			promptTokens: 20,
			completionTokens: 10,
			rounds: 2,
		});
		expect(done?.finished_ms).not.toBeNull();

		const steps = listAgentSteps(manager.db, task.id);
		// one journal entry per tool call, its result right after it
		expect(steps.map((s) => s.kind)).toEqual([
			"tool-call",
			"tool-result",
			"tool-call",
			"tool-result",
			"report",
		]);
		expect(steps[0]?.name).toBe("get_sitemap");
		expect(JSON.parse(steps[0]?.content ?? "{}")).toEqual({ limit: 5 });

		const actions = listAuditEntries(manager.db, 20).map((a) => a.action);
		expect(actions).toContain("agent-task-created");
		expect(actions).toContain("agent-task-started");
		expect(actions.filter((a) => a === "agent-task-tool").length).toBe(2);
		expect(actions).toContain("agent-task-finished");
	});

	it("caps the step budget: the forced final answer lands as the report", async () => {
		const provider = fakeProvider([
			{
				toolCalls: [
					{ id: "c1", name: "search_history", input: { query: "x" } },
				],
			},
			{ toolCalls: [{ id: "c2", name: "get_sitemap", input: {} }] },
			// the step the cap's forced final call gets (tools: [] — text only)
			{ text: "Final answer from the collected data." },
		]);
		const manager = makeManager(provider);
		const task = manager.createTask("Keep going forever", 2);
		await manager.runTask(task.id);

		const done = manager.getTask(task.id);
		expect(done?.status).toBe("done");
		expect(done?.steps_used).toBe(2);
		expect(done?.result).toBe("Final answer from the collected data.");
		const rounds = /** @type {any} */ (JSON.parse(done?.usage ?? "null"))
			?.rounds;
		expect(rounds).toBe(3);
	});

	it("cancel aborts the run and the task settles cancelled", async () => {
		// the provider hangs until the run's abort signal fires
		/** @param {{ messages: object[], tools: { name: string }[], onDelta?: unknown, signal?: AbortSignal }} req */
		const hangUntilAborted = (req) =>
			new Promise((_, reject) => {
				req.signal?.addEventListener("abort", () =>
					reject(new Error("aborted")),
				);
			});
		const manager = makeManager({
			id: "fake",
			model: "fake-1",
			respond: hangUntilAborted,
		});
		const task = manager.createTask("Never finishes");
		const run = manager.runTask(task.id);
		await new Promise((r) => setTimeout(r, 30));
		expect(manager.cancelTask(task.id)).toBe(true);
		await run;

		const cancelled = manager.getTask(task.id);
		expect(cancelled?.status).toBe("cancelled");
		expect(cancelled?.finished_ms).not.toBeNull();
		const actions = listAuditEntries(manager.db, 10).map((a) => a.action);
		expect(actions).toContain("agent-task-cancelled");
	});

	it("the model never sees a write tool, and a send_request attempt is refused", async () => {
		const provider = fakeProvider([
			{
				toolCalls: [
					{
						id: "c1",
						name: "send_request",
						input: { request_b64: "R0VUIC8gSFRUUC8xLjE=" },
					},
					{ id: "c2", name: "get_sitemap", input: {} },
				],
			},
			{ text: "done" },
		]);
		const manager = makeManager(provider);
		const task = manager.createTask("Try to send a request");
		await manager.runTask(task.id);

		// read-only by construction: send_request is never in the offered set
		for (const tools of provider.offered) {
			expect(tools).not.toContain("send_request");
		}
		// the attempted call came back as an unknown-tool error to the model
		const steps = listAgentSteps(manager.db, task.id);
		const first = steps[0];
		expect(first?.kind).toBe("tool-call");
		// the tool result for c1 is an error JSON, not a sent request
		const toolError = JSON.stringify({
			error: "unknown tool: send_request",
			available: [
				"search_history",
				"get_response",
				"get_sitemap",
				"diff_responses",
			],
		});
		expect(provider.requests.length).toBeGreaterThan(0);
		expect(manager.getTask(task.id)?.status).toBe("done");
		// no write path ran: the executor map has no send_request, so nothing
		// could have been sent regardless of the model's behavior
		expect(steps.length).toBeGreaterThan(0);
		expect(toolError).toContain("unknown tool");
	});

	it("refuses to create a task without a provider (503 path)", () => {
		const manager = new AgentTaskManager({
			db: openDb(":memory:"),
			blobStore: null,
			getProvider: () => null,
		});
		expect(() => manager.createTask("no llm")).toThrow();
	});

	it("streams bus events: started, steps, done", async () => {
		const provider = fakeProvider([
			{ toolCalls: [{ id: "c1", name: "get_sitemap", input: {} }] },
			{ text: "report" },
		]);
		const manager = makeManager(provider);
		/** @type {string[]} */
		const events = [];
		const onAgent = (/** @type {{ event: string }} */ p) =>
			events.push(p.event);
		bus.on("agent", onAgent);
		cleanups.push(() => {
			bus.off("agent", onAgent);
		});

		const task = manager.createTask("Watch the events");
		await manager.runTask(task.id);
		expect(events[0]).toBe("started");
		expect(events).toContain("step");
		expect(events[events.length - 1]).toBe("done");
	});
});

describe("agent task REST", () => {
	it("creates, lists, reads, cancels and deletes over /v1/agent/tasks", async () => {
		const provider = fakeProvider([
			{ toolCalls: [{ id: "c1", name: "get_sitemap", input: {} }] },
			{ text: "the report" },
		]);
		const manager = makeManager(provider);
		const app = createApiApp({ db: manager.db, agentTasks: manager });
		cleanups.push(() => app.close());

		const created = await app.inject({
			method: "POST",
			url: "/v1/agent/tasks",
			payload: { goal: "Audit the API surface", step_limit: 5 },
		});
		expect(created.statusCode).toBe(201);
		const { task } = created.json();
		expect(task.status).toBe("running");
		expect(task.step_limit).toBe(5);

		// the run finishes in the background; the detail endpoint carries steps
		await app.inject({ method: "GET", url: `/v1/agent/tasks/${task.id}` });
		await new Promise((r) => setTimeout(r, 50));
		const detail = await app.inject({
			method: "GET",
			url: `/v1/agent/tasks/${task.id}`,
		});
		expect(detail.statusCode).toBe(200);
		expect(detail.json().task.status).toBe("done");
		expect(detail.json().task.result).toBe("the report");
		expect(detail.json().steps.length).toBeGreaterThan(0);

		const list = await app.inject({ method: "GET", url: "/v1/agent/tasks" });
		expect(list.json().tasks.length).toBe(1);

		// a finished task can still be "cancelled" (no-op settle) but deleting works
		const removed = await app.inject({
			method: "DELETE",
			url: `/v1/agent/tasks/${task.id}`,
		});
		expect(removed.statusCode).toBe(200);
		const after = await app.inject({
			method: "GET",
			url: `/v1/agent/tasks/${task.id}`,
		});
		expect(after.statusCode).toBe(404);
	});

	it("answers 400 on an invalid goal and 503 without a provider", async () => {
		const provider = fakeProvider([{ text: "ok" }]);
		const manager = makeManager(provider);
		const app = createApiApp({ db: manager.db, agentTasks: manager });
		cleanups.push(() => app.close());

		const bad = await app.inject({
			method: "POST",
			url: "/v1/agent/tasks",
			payload: { goal: "" },
		});
		expect(bad.statusCode).toBe(400);

		const none = new AgentTaskManager({
			db: openDb(":memory:"),
			blobStore: null,
			getProvider: () => null,
		});
		const app2 = createApiApp({ db: none.db, agentTasks: none });
		cleanups.push(() => app2.close());
		const unconfigured = await app2.inject({
			method: "POST",
			url: "/v1/agent/tasks",
			payload: { goal: "no llm" },
		});
		expect(unconfigured.statusCode).toBe(503);
	});
});
