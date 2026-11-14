// Engine API routes: chat. Split out of rest.js so no file crosses the
// 400-line rule. Registered by createApiApp with the shared deps object.
import { z } from "zod";
import { AgentTaskError } from "../../agent/index.js";
import { ChatError } from "../../chat/index.js";
import {
	addAuditEntry,
	listAgentSteps,
	setChatSessionMode,
} from "../../store/repo.js";

/**
 * @param {import("fastify").FastifyInstance} app
 * @param {import("./index.js").RouteDeps} deps
 */
export function registerChatRoutes(app, deps) {
	const { opts, chat, agentTasks } = deps;

	// ---- chat (M8, read-only) ------------------------------------------

	const CHAT_SESSION_INPUT = z.object({
		title: z.string().max(200).optional(),
	});
	const CHAT_MESSAGE_INPUT = z.object({
		content: z.string().min(1).max(16384),
		pinned_flow_ids: z.array(z.number().int().positive()).max(5).optional(),
	});
	// NIM ids look like "z-ai/glm-5.3-flash", Ollama like "qwen3:8b"
	const CHAT_MODEL_INPUT = z.object({
		model: z
			.string()
			.min(1)
			.max(200)
			.regex(/^[A-Za-z0-9._@:/-]+$/),
		provider: z.enum(["nim", "local", "cloudflare"]).optional(),
	});
	/** REST is snake_case, the manager is camelCase — one explicit mapping. */
	const toSendMessage = (
		/** @type {{ content: string, pinned_flow_ids?: number[] }} */ data,
	) => ({ content: data.content, pinnedFlowIds: data.pinned_flow_ids });

	/**
	 * One agent task for JSON. Usage stays a parsed object when present.
	 * @param {import("../../store/repo.js").AgentTaskRow} task
	 * @returns {Record<string, unknown>}
	 */
	function serializeAgentTask(task) {
		return {
			id: task.id,
			goal: task.goal,
			status: task.status,
			steps_used: task.steps_used,
			step_limit: task.step_limit,
			result: task.result,
			error: task.error,
			usage: task.usage === null ? null : JSON.parse(task.usage),
			created_ms: task.created_ms,
			finished_ms: task.finished_ms,
		};
	}

	app.get("/v1/chat/provider", async () => chat.describeProvider());

	app.get("/v1/chat/providers", async () => ({
		current: chat.describeProvider(),
		available: chat.providerAvailability(),
	}));

	app.get("/v1/chat/models", async (request, reply) => {
		const q = /** @type {any} */ (request.query);
		const requested = /** @type {any} */ (q?.provider);
		const current = chat.getProvider()?.id;
		const kind =
			requested === "nim" || requested === "local" || requested === "cloudflare"
				? requested
				: (current ?? "nim");
		try {
			return {
				provider: kind,
				models: await chat.listProviderModels(kind),
			};
		} catch (err) {
			if (err instanceof ChatError) {
				return reply.code(503).send({ error: err.code, message: err.message });
			}
			return reply.code(502).send({
				error: "model-list-failed",
				message: String(err).slice(0, 200),
			});
		}
	});

	// ---- M11: write mode + confirmations --------------------------------
	const CHAT_MODE_INPUT = z.object({
		mode: z.enum(["readonly", "write"]),
	});
	app.put("/v1/chat/sessions/:id/mode", async (request, reply) => {
		const id = Number(/** @type {any} */ (request.params).id);
		if (!Number.isInteger(id) || id <= 0) {
			return reply.code(400).send({ error: "invalid-id" });
		}
		const parsed = CHAT_MODE_INPUT.safeParse(request.body ?? {});
		if (!parsed.success) {
			return reply
				.code(400)
				.send({ error: "invalid-request", message: parsed.error.message });
		}
		const updated = setChatSessionMode(opts.db, id, parsed.data.mode);
		if (updated === undefined) {
			return reply.code(404).send({ error: "not-found" });
		}
		addAuditEntry(opts.db, {
			actor: "user",
			action: "chat-mode-set",
			params: JSON.stringify({ session_id: id, mode: parsed.data.mode }),
			resultSummary: parsed.data.mode,
		});
		return { session: updated };
	});

	app.get("/v1/chat/sessions/:id/confirmations", async (request, reply) => {
		const id = Number(/** @type {any} */ (request.params).id);
		if (!Number.isInteger(id) || id <= 0) {
			return reply.code(400).send({ error: "invalid-id" });
		}
		return { confirmations: chat.listConfirmations(id) };
	});

	app.post("/v1/chat/confirmations/:id/decision", async (request, reply) => {
		const id = String(/** @type {any} */ (request.params).id);
		const parsed = z
			.object({ approved: z.boolean() })
			.safeParse(request.body ?? {});
		if (!parsed.success) {
			return reply
				.code(400)
				.send({ error: "invalid-request", message: parsed.error.message });
		}
		const resolved = chat.decideConfirmation(id, parsed.data.approved);
		if (!resolved) {
			return reply.code(404).send({ error: "not-found" });
		}
		return { ok: true };
	});

	app.put("/v1/chat/model", async (request, reply) => {
		const parsed = CHAT_MODEL_INPUT.safeParse(request.body ?? {});
		if (!parsed.success) {
			return reply
				.code(400)
				.send({ error: "invalid-request", message: parsed.error.message });
		}
		const current = chat.getProvider()?.id;
		const kind =
			/** @type {import("../../../agent/providers/index.js").ProviderKind} */ (
				parsed.data.provider ?? current ?? "nim"
			);
		try {
			return { provider: chat.setProvider(kind, parsed.data.model) };
		} catch (err) {
			if (err instanceof ChatError) {
				return reply.code(503).send({ error: err.code, message: err.message });
			}
			throw err;
		}
	});

	app.post("/v1/chat/sessions", async (request, reply) => {
		const parsed = CHAT_SESSION_INPUT.safeParse(request.body ?? {});
		if (!parsed.success) {
			return reply
				.code(400)
				.send({ error: "invalid-request", message: parsed.error.message });
		}
		const session = chat.createSession({ title: parsed.data.title });
		return reply.code(201).send({ session });
	});

	app.get("/v1/chat/sessions", async () => ({
		sessions: chat.listSessions(),
	}));

	app.get("/v1/chat/sessions/:id", async (request, reply) => {
		const id = Number(/** @type {any} */ (request.params).id);
		if (!Number.isInteger(id) || id <= 0) {
			return reply.code(400).send({ error: "invalid-id" });
		}
		try {
			return chat.getSession(id);
		} catch (err) {
			if (err instanceof ChatError && err.code === "session-not-found") {
				return reply.code(404).send({ error: "not-found" });
			}
			throw err;
		}
	});

	app.delete("/v1/chat/sessions/:id", async (request, reply) => {
		const id = Number(/** @type {any} */ (request.params).id);
		if (!Number.isInteger(id) || id <= 0) {
			return reply.code(400).send({ error: "invalid-id" });
		}
		return chat.deleteSession(id)
			? { ok: true }
			: reply.code(404).send({ error: "not-found" });
	});

	// --- Multi-step agent tasks (post-MVP backlog, ADR-20) ---
	const AGENT_TASK_INPUT = z.object({
		goal: z.string().min(1).max(4096),
		step_limit: z.number().int().min(1).max(100).optional(),
	});

	app.post("/v1/agent/tasks", async (request, reply) => {
		const parsed = AGENT_TASK_INPUT.safeParse(request.body);
		if (!parsed.success) {
			return reply
				.code(400)
				.send({ error: "invalid-request", message: parsed.error.message });
		}
		try {
			const task = agentTasks.createTask(
				parsed.data.goal,
				parsed.data.step_limit,
			);
			return reply.code(201).send({ task: serializeAgentTask(task) });
		} catch (err) {
			if (err instanceof AgentTaskError && err.code === "llm-not-configured") {
				return reply.code(503).send({ error: "llm-not-configured" });
			}
			throw err;
		}
	});

	app.get("/v1/agent/tasks", async () => ({
		tasks: agentTasks.listTasks().map(serializeAgentTask),
	}));

	app.get("/v1/agent/tasks/:id", async (request, reply) => {
		const id = Number(/** @type {any} */ (request.params).id);
		if (!Number.isInteger(id) || id <= 0) {
			return reply.code(400).send({ error: "invalid-id" });
		}
		const task = agentTasks.getTask(id);
		if (task === undefined) {
			return reply.code(404).send({ error: "not-found" });
		}
		return {
			task: serializeAgentTask(task),
			steps: listAgentSteps(opts.db, id),
		};
	});

	app.post("/v1/agent/tasks/:id/cancel", async (request, reply) => {
		const id = Number(/** @type {any} */ (request.params).id);
		if (!Number.isInteger(id) || id <= 0) {
			return reply.code(400).send({ error: "invalid-id" });
		}
		const ok = agentTasks.cancelTask(id);
		if (!ok) {
			return reply.code(404).send({ error: "not-found" });
		}
		const task = agentTasks.getTask(id);
		return {
			task: task === undefined ? undefined : serializeAgentTask(task),
		};
	});

	app.delete("/v1/agent/tasks/:id", async (request, reply) => {
		const id = Number(/** @type {any} */ (request.params).id);
		if (!Number.isInteger(id) || id <= 0) {
			return reply.code(400).send({ error: "invalid-id" });
		}
		return agentTasks.deleteTask(id)
			? { ok: true }
			: reply.code(404).send({ error: "not-found" });
	});

	// Send a message and stream the agent run as Server-Sent Events.
	// Event names match the ChatEvent types; every data payload is JSON.
	app.post("/v1/chat/sessions/:id/messages", async (request, reply) => {
		const id = Number(/** @type {any} */ (request.params).id);
		if (!Number.isInteger(id) || id <= 0) {
			return reply.code(400).send({ error: "invalid-id" });
		}
		const parsed = CHAT_MESSAGE_INPUT.safeParse(request.body);
		if (!parsed.success) {
			return reply
				.code(400)
				.send({ error: "invalid-request", message: parsed.error.message });
		}
		if (!chat.configured()) {
			return reply.code(503).send({
				error: "llm-not-configured",
				message:
					"no LLM provider configured (set BC_LLM_PROVIDER + NVIDIA_API_KEY, or BC_LLM_PROVIDER=local + BC_LOCAL_MODEL)",
			});
		}
		// 404 must be a normal JSON reply — after the SSE hijack there is
		// no status code anymore, only event streams
		try {
			chat.getSession(id);
		} catch (err) {
			if (err instanceof ChatError && err.code === "session-not-found") {
				return reply.code(404).send({ error: "not-found" });
			}
			throw err;
		}
		reply.hijack();
		reply.raw.writeHead(200, {
			"content-type": "text/event-stream",
			"cache-control": "no-cache",
			connection: "keep-alive",
			"x-accel-buffering": "no",
		});
		let finished = false;
		const controller = new AbortController();
		/** @param {string} event @param {unknown} data */
		const send = (event, data) => {
			if (!finished) {
				reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
			}
		};
		// client-gone detection must watch the RESPONSE stream: since Node
		// 13, `request.raw` "close" fires as soon as the (small) POST body
		// is consumed — listening there aborted every request mid-run
		// before the model produced a single token. `reply.raw` close fires
		// on a dropped connection (and on our own end(), guarded above).
		reply.raw.on("close", () => {
			if (!finished) controller.abort();
		});
		try {
			await chat.sendMessage(id, toSendMessage(parsed.data), {
				onEvent: (event) => send(event.type, event),
				signal: controller.signal,
			});
		} catch (err) {
			if (err instanceof ChatError) {
				send("error", { code: err.code, message: err.message });
			} else {
				send("error", {
					code: "chat-failed",
					message: err instanceof Error ? err.message : String(err),
				});
			}
		} finally {
			finished = true;
			reply.raw.end();
		}
	});
}
