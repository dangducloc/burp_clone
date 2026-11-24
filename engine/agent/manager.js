// Multi-step autonomous agent (post-MVP backlog, ADR-20).
//
// A task is one goal the agent works on its own: it chooses its steps, chains
// the read tools across many provider rounds, and lands a structured report —
// decoupled from a chat thread. The run reuses agent/loop.js's runAgent (the
// same round/budget machinery the chatbot uses), the same read-tool executors
// as the chatbot, and writes its own audit trail. ADR-7 carries over: tasks
// are READ-ONLY by construction — the read tool set is all the model ever
// sees, so there is no confirmation card to bypass and no write gate to
// re-implement. Progress journals into agent_step (migration 016) and streams
// on the `agent` bus event so the UI can follow a run live.

import { runAgent } from "../../agent/loop.js";
import { buildTaskPrompt } from "../../agent/prompts/index.js";
import { findToolDef, READ_TOOLS } from "../../agent/tools_schema.js";
import { EXECUTORS } from "../chat/tools.js";
import { emitAgentEvent } from "../store/bus.js";
import {
	addAgentStep,
	addAuditEntry,
	createAgentTask,
	deleteAgentTask,
	getAgentTask,
	listAgentTasks,
	setAgentTaskProgress,
	setAgentTaskStatus,
} from "../store/repo.js";

/** Error with a REST-mappable code, mirroring engine/chat's ChatError. */
export class AgentTaskError extends Error {
	/**
	 * @param {string} code
	 * @param {string} message
	 */
	constructor(code, message) {
		super(message);
		this.code = code;
	}
}

/**
 * @typedef {Object} AgentTaskManagerOpts
 * @property {import("better-sqlite3").Database} db
 * @property {import("../store/blobs.js").BlobStore | null} blobStore
 * @property {() => import("../../agent/loop.js").LLMProvider | null} getProvider
 * @property {number} [outputBudgetBytes] - per-task tool-output budget, default 32 KiB
 * @property {number} [defaultSteps] - default round budget per task, default 25
 */
export class AgentTaskManager {
	/** @param {AgentTaskManagerOpts} opts */
	constructor({ db, blobStore, getProvider, outputBudgetBytes, defaultSteps }) {
		this.db = db;
		this.ctx = { db, blobStore };
		this.getProvider = getProvider;
		this.outputBudgetBytes = outputBudgetBytes ?? 32 * 1024;
		this.defaultSteps = defaultSteps ?? 25;
		/** @type {Map<number, AbortController>} */
		this.controllers = new Map();
		/** @type {Map<number, Promise<import("../store/repo.js").AgentTaskRow | undefined>>} */
		this.runs = new Map();
	}

	/**
	 * Creates a task row and starts the run in the background. The provider
	 * is checked here so a misconfigured engine answers 503 at creation
	 * instead of failing the task a moment later.
	 * @param {string} goal
	 * @param {number} [stepLimit]
	 * @returns {import("../store/repo.js").AgentTaskRow}
	 */
	createTask(goal, stepLimit) {
		if (this.getProvider() === null) {
			throw new AgentTaskError(
				"llm-not-configured",
				"no chat provider is configured",
			);
		}
		const task = createAgentTask(this.db, {
			goal,
			stepLimit: stepLimit ?? this.defaultSteps,
		});
		addAuditEntry(this.db, {
			actor: "user",
			action: "agent-task-created",
			params: JSON.stringify({
				task_id: task.id,
				goal,
				step_limit: task.step_limit,
			}),
			resultSummary: "pending",
		});
		// fire-and-forget: REST answers 201 immediately, progress streams on
		// the bus; tests await runTask directly (it joins the in-flight run)
		void this.runTask(task.id);
		return getAgentTask(this.db, task.id) ?? task;
	}

	/**
	 * Runs one task to completion. Idempotent per task id: a second call for
	 * a task that already runs JOINS the in-flight promise instead of
	 * starting a second run.
	 * @param {number} taskId
	 * @returns {Promise<import("../store/repo.js").AgentTaskRow | undefined>}
	 */
	async runTask(taskId) {
		const existing = this.runs.get(taskId);
		if (existing !== undefined) {
			return existing;
		}
		const run = this.execute(taskId).finally(() => {
			this.runs.delete(taskId);
		});
		this.runs.set(taskId, run);
		return run;
	}

	/**
	 * @param {number} taskId
	 * @returns {Promise<import("../store/repo.js").AgentTaskRow | undefined>}
	 */
	async execute(taskId) {
		const task = getAgentTask(this.db, taskId);
		if (task === undefined || this.controllers.has(taskId)) {
			return task;
		}
		// the guarded transition: only a pending task starts running — this is
		// also the crash-recovery boundary (a running row left by a dead
		// process never resumes; it stays until cancelled or deleted)
		if (!setAgentTaskStatus(this.db, taskId, "running")) {
			return getAgentTask(this.db, taskId);
		}
		const provider = this.getProvider();
		if (provider === null) {
			setAgentTaskStatus(this.db, taskId, "error", {
				error: "llm-not-configured",
				finishedMs: Date.now(),
			});
			emitAgentEvent({
				event: "error",
				task_id: taskId,
				error: "llm-not-configured",
			});
			return getAgentTask(this.db, taskId);
		}
		const controller = new AbortController();
		this.controllers.set(taskId, controller);
		emitAgentEvent({ event: "started", task_id: taskId });
		addAuditEntry(this.db, {
			actor: "agent",
			action: "agent-task-started",
			params: JSON.stringify({
				task_id: taskId,
				provider: provider.id,
				model: provider.model,
			}),
			resultSummary: "running",
		});

		let stepIdx = 0;
		let toolCalls = 0;
		/**
		 * Persists one journal entry + bus event; returns false when the task
		 * row is gone (deleted mid-run).
		 * @param {import("../store/repo.js").AgentStepRow["kind"]} stepKind
		 * @param {string | undefined} name
		 * @param {string} content
		 * @param {number | undefined} [bytes]
		 */
		const journal = (stepKind, name, content, bytes) => {
			stepIdx += 1;
			const id = addAgentStep(this.db, {
				taskId,
				idx: stepIdx,
				kind: stepKind,
				...(name !== undefined ? { name } : {}),
				content,
			});
			if (id === 0) return false;
			emitAgentEvent({
				event: "step",
				task_id: taskId,
				idx: stepIdx,
				kind: stepKind,
				...(name !== undefined ? { name } : {}),
				...(bytes !== undefined ? { bytes } : {}),
			});
			return true;
		};

		try {
			const result = await runAgent({
				provider,
				system: buildTaskPrompt({ tools: READ_TOOLS }),
				messages: [{ role: "user", content: task.goal }],
				tools: READ_TOOLS,
				executors: {
					search_history: (args) =>
						this.runReadTool(taskId, "search_history", args),
					get_response: (args) =>
						this.runReadTool(taskId, "get_response", args),
					get_endpoint_context: (args) =>
						this.runReadTool(taskId, "get_endpoint_context", args),
					get_scan_plan: (args) =>
						this.runReadTool(taskId, "get_scan_plan", args),
					list_scan_jobs: (args) =>
						this.runReadTool(taskId, "list_scan_jobs", args),
					get_scan_findings: (args) =>
						this.runReadTool(taskId, "get_scan_findings", args),
					get_sitemap: (args) => this.runReadTool(taskId, "get_sitemap", args),
					diff_responses: (args) =>
						this.runReadTool(taskId, "diff_responses", args),
				},
				maxRounds: task.step_limit,
				outputBudgetBytes: this.outputBudgetBytes,
				onEvent: (event) => {
					if (event.type === "tool-call") {
						toolCalls += 1;
						const alive = journal(
							"tool-call",
							String(event.name),
							JSON.stringify(event.input ?? {}),
						);
						if (alive) {
							setAgentTaskProgress(this.db, taskId, toolCalls);
						}
					} else if (event.type === "tool-result") {
						journal(
							"tool-result",
							String(event.name),
							`${event.bytes ?? 0} bytes`,
							event.bytes ?? 0,
						);
					}
				},
				signal: controller.signal,
			});
			journal("report", "report", result.answer);
			setAgentTaskStatus(this.db, taskId, "done", {
				result: result.answer,
				usage: {
					promptTokens: result.promptTokens,
					completionTokens: result.completionTokens,
					rounds: result.rounds,
				},
				finishedMs: Date.now(),
			});
			addAuditEntry(this.db, {
				actor: "agent",
				action: "agent-task-finished",
				params: JSON.stringify({ task_id: taskId }),
				resultSummary: `${result.toolCalls.length} tool call(s), ${result.rounds} round(s), ${Buffer.byteLength(result.answer)} byte report`,
			});
			emitAgentEvent({ event: "done", task_id: taskId, status: "done" });
		} catch (error) {
			const cancelled = controller.signal.aborted;
			const message = error instanceof Error ? error.message : String(error);
			setAgentTaskStatus(this.db, taskId, cancelled ? "cancelled" : "error", {
				...(cancelled ? {} : { error: message }),
				finishedMs: Date.now(),
			});
			addAuditEntry(this.db, {
				actor: "agent",
				action: cancelled ? "agent-task-cancelled" : "agent-task-failed",
				params: JSON.stringify({ task_id: taskId }),
				resultSummary: cancelled ? "cancelled by user" : message,
			});
			emitAgentEvent({
				event: cancelled ? "cancelled" : "error",
				task_id: taskId,
				...(cancelled ? {} : { error: message }),
			});
		} finally {
			this.controllers.delete(taskId);
		}
		return getAgentTask(this.db, taskId);
	}

	/**
	 * One read-tool step: shared zod schema → shared executor → audit. The
	 * same gate the chatbot's runAuditedTool applies, minus the session.
	 * @param {number} taskId
	 * @param {string} name
	 * @param {unknown} args
	 * @returns {string} JSON tool output
	 */
	runReadTool(taskId, name, args) {
		const def = findToolDef(name);
		const executor = EXECUTORS[name];
		if (def === undefined || executor === undefined) {
			return JSON.stringify({ error: `unknown tool: ${name}` });
		}
		const parsed = def.parameters.safeParse(args ?? {});
		if (!parsed.success) {
			return JSON.stringify({
				error: "invalid-tool-args",
				message: parsed.error.message,
			});
		}
		const output = executor(this.ctx, parsed.data);
		addAuditEntry(this.db, {
			actor: "agent",
			action: "agent-task-tool",
			params: JSON.stringify({
				tool: name,
				args: parsed.data,
				task_id: taskId,
			}),
			resultSummary: `${Buffer.byteLength(output)} bytes`,
		});
		return output;
	}

	/**
	 * Cancels a running task (or marks a stale pending/running row cancelled).
	 * @param {number} taskId
	 * @returns {boolean} true when the task existed
	 */
	cancelTask(taskId) {
		const task = getAgentTask(this.db, taskId);
		if (task === undefined) return false;
		const controller = this.controllers.get(taskId);
		if (controller !== undefined) {
			controller.abort();
			return true;
		}
		// not running in this process: a pending row, or one left behind by a
		// restart — settle it straight to cancelled so it is not stuck
		if (task.status === "pending" || task.status === "running") {
			setAgentTaskStatus(this.db, taskId, "cancelled", {
				finishedMs: Date.now(),
			});
			addAuditEntry(this.db, {
				actor: "user",
				action: "agent-task-cancelled",
				params: JSON.stringify({ task_id: taskId }),
				resultSummary: "cancelled (not running)",
			});
			emitAgentEvent({ event: "cancelled", task_id: taskId });
		}
		return true;
	}

	/**
	 * @param {number} taskId
	 * @returns {boolean} true when a row was deleted (steps cascade)
	 */
	deleteTask(taskId) {
		this.cancelTask(taskId);
		const deleted = deleteAgentTask(this.db, taskId);
		if (deleted) {
			addAuditEntry(this.db, {
				actor: "user",
				action: "agent-task-deleted",
				params: JSON.stringify({ task_id: taskId }),
				resultSummary: "deleted",
			});
		}
		return deleted;
	}

	/** @returns {import("../store/repo.js").AgentTaskRow[]} */
	listTasks() {
		return listAgentTasks(this.db);
	}

	/**
	 * @param {number} taskId
	 * @returns {import("../store/repo.js").AgentTaskRow | undefined}
	 */
	getTask(taskId) {
		return getAgentTask(this.db, taskId);
	}
}
