// Multi-step agent task verification (post-MVP backlog, ADR-20, re-runnable).
//
// Drives the real AgentTaskManager (its migration, repository, bus events and
// audit trail) with a SCRIPTED provider — no LLM in the loop, so the demo is
// deterministic and runs anywhere. It covers the whole contract:
//
//   1. a goal runs to a report and the task settles `done`
//   2. the journal records every tool call, its result, and the report in order
//   3. usage (tokens, rounds) and the step count land on the row
//   4. the step budget caps the run and the forced final answer is the report
//   5. read-only by construction: no write tool is ever offered, and a
//      send_request attempt is refused as an unknown tool
//   6. cancel settles a running task `cancelled`
//   7. progress streams on the `agent` bus event (started → step → done)
//   8. every step is audited
//   9. the REST surface creates a task and reads its journal back
//
// Usage: node docs/demos/agent-task-verify.mjs

import { AgentTaskManager } from "../../engine/agent/manager.js";
import { createApiApp } from "../../engine/api/rest.js";
import { bus } from "../../engine/store/bus.js";
import {
	addScopeRule,
	createFlow,
	finishFlow,
	listAgentSteps,
	listAuditEntries,
	openDb,
	recordResponseHead,
} from "../../engine/store/repo.js";

/** @type {Array<[string, boolean, string]>} */
const results = [];
let pass = true;

/**
 * @param {string} name
 * @param {boolean} ok
 * @param {string} detail
 */
function check(name, ok, detail) {
	if (!ok) pass = false;
	results.push([name, ok, detail]);
}

/**
 * A scripted provider: one StepResult per respond call, the last repeating
 * when the script runs out. Records every message list and tool list offered.
 * @param {Array<{ text?: string, toolCalls?: Array<{ id: string, name: string, input: unknown }> }>} steps
 */
function scripted(steps) {
	let i = 0;
	return {
		/** @type {object[][]} */
		requests: [],
		/** @type {string[][]} */
		offered: [],
		id: "scripted",
		model: "scripted-1",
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

/** A db with a little recorded traffic for the read tools to find. */
function seededDb() {
	const db = openDb(":memory:");
	addScopeRule(db, { kind: "include", hostRegex: ".*" });
	for (const target of ["/api/login", "/api/me"]) {
		const id = createFlow(db, {
			source: "proxy",
			scheme: "http",
			host: "app.local",
			port: 80,
			method: target === "/api/login" ? "POST" : "GET",
			target,
			reqHead: Buffer.from(
				`${target === "/api/login" ? "POST" : "GET"} ${target} HTTP/1.1\r\nHost: app.local\r\n\r\n`,
				"latin1",
			),
		});
		recordResponseHead(db, id, {
			status: 200,
			resHead: Buffer.from(
				"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n",
				"latin1",
			),
		});
		finishFlow(db, id, { state: "complete", status: 200, durationMs: 1 });
	}
	return db;
}

// 1–3. a full run: report, journal, usage
{
	const provider = scripted([
		{
			toolCalls: [
				{ id: "c1", name: "get_sitemap", input: { limit: 10 } },
				{ id: "c2", name: "get_response", input: { flow_id: 1 } },
			],
		},
		{
			text: "Two endpoints (/api/login, /api/me); sessions are issued at login.",
		},
	]);
	const manager = new AgentTaskManager({
		db: seededDb(),
		blobStore: null,
		getProvider: () => provider,
	});
	const task = manager.createTask("Map the authentication surface");
	await manager.runTask(task.id);
	const done = manager.getTask(task.id);

	check(
		"the goal runs to a report and the task settles done",
		done?.status === "done" && (done?.result ?? "").includes("/api/login"),
		`status=${done?.status} report=${Buffer.byteLength(done?.result ?? "")}B`,
	);

	const steps = listAgentSteps(manager.db, task.id);
	check(
		"the journal records calls, results and the report in order",
		steps.map((s) => s.kind).join(",") ===
			"tool-call,tool-result,tool-call,tool-result,report",
		steps.map((s) => `${s.kind}:${s.name ?? "-"}`).join(" "),
	);

	const usage = JSON.parse(done?.usage ?? "null");
	check(
		"usage and the step count land on the row",
		done?.steps_used === 2 &&
			usage?.rounds === 2 &&
			usage.promptTokens === 20 &&
			done?.finished_ms !== null,
		`steps=${done?.steps_used} rounds=${usage?.rounds} tokens=${usage?.promptTokens}`,
	);

	// 4. the budget caps the run
	const capped = new AgentTaskManager({
		db: seededDb(),
		blobStore: null,
		getProvider: () =>
			scripted([
				{
					toolCalls: [
						{ id: "c1", name: "search_history", input: { query: "x" } },
					],
				},
				{ text: "Forced final answer from the data already collected." },
			]),
	});
	const cappedTask = capped.createTask("Keep going forever", 1);
	await capped.runTask(cappedTask.id);
	const cappedDone = capped.getTask(cappedTask.id);
	check(
		"the step budget caps the run; the forced answer is the report",
		cappedDone?.status === "done" &&
			cappedDone.steps_used === 1 &&
			(cappedDone.result ?? "").includes("Forced final answer"),
		`steps=${cappedDone?.steps_used}/${cappedDone?.step_limit} rounds=${JSON.parse(cappedDone?.usage ?? "null")?.rounds}`,
	);

	// 5. the read-only boundary
	const attacker = scripted([
		{
			toolCalls: [
				{
					id: "c1",
					name: "send_request",
					input: { request_b64: "R0VUIC8gSFRUUC8xLjE=" },
				},
			],
		},
		{ text: "No sending tool available; reported instead." },
	]);
	const ro = new AgentTaskManager({
		db: seededDb(),
		blobStore: null,
		getProvider: () => attacker,
	});
	const roTask = ro.createTask("Try to send a request");
	await ro.runTask(roTask.id);
	check(
		"read-only by construction: no write tool is ever offered",
		attacker.offered.every((tools) => !tools.includes("send_request")) &&
			attacker.offered.length > 0,
		`offered=${[...new Set(attacker.offered.flat())].sort().join(",")}`,
	);
	// the read-only gate has two layers: the loop is handed no such executor,
	// and the manager's own tool resolver refuses the name outright
	const roRefusal = ro.runReadTool(roTask.id, "send_request", {
		request_b64: "R0VUIC8gSFRUUC8xLjE=",
	});
	check(
		"a send_request attempt is refused as an unknown tool",
		roRefusal.includes("unknown tool: send_request") &&
			ro.db
				.prepare(
					"SELECT COUNT(*) AS n FROM agent_step WHERE task_id = ? AND name = 'send_request'",
				)
				.get(roTask.id).n >= 1,
		roRefusal,
	);

	// 6. cancel
	const hang = {
		id: "scripted",
		model: "scripted-1",
		/** @param {{ signal?: AbortSignal }} req */
		respond: (req) =>
			new Promise((_, reject) => {
				req.signal?.addEventListener("abort", () =>
					reject(new Error("aborted")),
				);
			}),
	};
	const canceller = new AgentTaskManager({
		db: seededDb(),
		blobStore: null,
		getProvider: () => hang,
	});
	const slow = canceller.createTask("Never finishes");
	const run = canceller.runTask(slow.id);
	await new Promise((r) => setTimeout(r, 30));
	const cancelled = canceller.cancelTask(slow.id);
	await run;
	check(
		"cancel settles a running task cancelled",
		cancelled === true && canceller.getTask(slow.id)?.status === "cancelled",
		`status=${canceller.getTask(slow.id)?.status}`,
	);

	// 7. bus events
	const events = [];
	const onAgent = (/** @type {{ event: string }} */ p) => events.push(p.event);
	bus.on("agent", onAgent);
	const busTask = manager.createTask("Watch the events");
	await manager.runTask(busTask.id);
	bus.off("agent", onAgent);
	check(
		"progress streams on the agent bus event (started → step → done)",
		events[0] === "started" &&
			events.includes("step") &&
			events[events.length - 1] === "done",
		`${events.length} events: ${events.slice(0, 4).join(",")}…`,
	);

	// 8. audit
	const actions = listAuditEntries(manager.db, 50).map((a) => a.action);
	check(
		"every step is audited",
		actions.includes("agent-task-created") &&
			actions.includes("agent-task-started") &&
			actions.includes("agent-task-finished") &&
			actions.filter((a) => a === "agent-task-tool").length === 2,
		`${actions.filter((a) => a.startsWith("agent-task")).length} agent-task entries`,
	);

	// 9. REST — an isolated manager so the list is this task alone
	const restManager = new AgentTaskManager({
		db: seededDb(),
		blobStore: null,
		getProvider: () =>
			scripted([
				{ toolCalls: [{ id: "c1", name: "get_sitemap", input: {} }] },
				{ text: "the report" },
			]),
	});
	const app = createApiApp({ db: restManager.db, agentTasks: restManager });
	const created = await app.inject({
		method: "POST",
		url: "/v1/agent/tasks",
		payload: { goal: "Audit the API surface", step_limit: 5 },
	});
	const { task: restTask } = created.json();
	await new Promise((r) => setTimeout(r, 50));
	const detail = await app.inject({
		method: "GET",
		url: `/v1/agent/tasks/${restTask.id}`,
	});
	const listed = await app.inject({ method: "GET", url: "/v1/agent/tasks" });
	check(
		"the REST surface creates a task and reads its journal back",
		created.statusCode === 201 &&
			detail.statusCode === 200 &&
			detail.json().task.status === "done" &&
			detail.json().steps.length > 0 &&
			listed.json().tasks.length === 1,
		`201 → ${detail.json().task.status}, ${detail.json().steps.length} steps, listed=${listed.json().tasks.length}`,
	);
	await app.close();
}

console.log("agent task verification (scripted provider — no LLM)\n");
for (const [name, ok, detail] of results) {
	console.log(`  ${ok ? "PASS" : "FAIL"}  ${name.padEnd(52)} ${detail}`);
}
console.log(
	`\n  result: ${pass ? "PASS — agent task criteria met" : "FAIL"}  (${results.filter(([, ok]) => ok).length}/${results.length})\n`,
);
process.exit(pass ? 0 : 1);
