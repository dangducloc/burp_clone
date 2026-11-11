// ChatManager (M8): sessions + orchestration of the read-only chatbot.
//
// Responsibilities:
//   - persist conversations (chat_session / chat_message, migration 008)
//   - rebuild provider messages from history (tool rounds collapse to a
//     short summary — full tool outputs are not persisted, they can be
//     re-fetched with the tools if the model needs them again)
//   - include user-pinned flows as <untrusted_http_data> context
//   - validate tool arguments against the shared zod schemas and run the
//     engine-side executors
//   - write an audit_log entry for every tool call (M8 "done when")
//
// The provider is injected (or built from env lazily) so tests can run the
// whole manager with a fake provider and no SDK.

import {
	DEFAULT_MAX_ROUNDS,
	runAgent,
	wrapUntrusted,
} from "../../agent/loop.js";
import { buildSystemPrompt } from "../../agent/prompts/index.js";
import {
	makeProvider as buildProvider,
	providerConfigFromEnv,
} from "../../agent/providers/index.js";
import { findToolDef, READ_TOOLS } from "../../agent/tools_schema.js";
import {
	addAuditEntry,
	addChatMessage,
	createChatSession,
	deleteChatSession,
	getChatMessages,
	getChatSession,
	listChatSessions,
} from "../store/repo.js";
import { EXECUTORS } from "./tools.js";

/** @typedef {import("../../agent/loop.js").LLMProvider} LLMProvider */

// Per-question tool-output budget for chat. Matches MAX_TOOL_OUTPUT_BYTES in
// agent/evals/questions.js — the M8 eval asserts on exactly this number.
const CHAT_OUTPUT_BUDGET_BYTES = 16384;

/** Error with an HTTP-mappable code (matches the REST error shape). */
export class ChatError extends Error {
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
 * @typedef {Object} ChatEvent
 * @property {"start" | "round" | "delta" | "tool-call" | "tool-result" | "done"} type
 * @property {number} [userMessageId]
 * @property {number} [messageId]
 * @property {number} [round]
 * @property {string} [text]
 * @property {string} [id]
 * @property {string} [name]
 * @property {unknown} [input]
 * @property {number} [bytes]
 * @property {{ promptTokens: number, completionTokens: number }} [usage]
 * @property {{ name: string, input: unknown, bytes: number }[]} [toolCalls]
 * @property {number} [rounds]
 */

export class ChatManager {
	/**
	 * @param {Object} opts
	 * @param {import("better-sqlite3").Database} opts.db
	 * @param {import("../store/blobs.js").BlobStore | null} [opts.blobStore]
	 * @param {LLMProvider} [opts.provider] - prebuilt provider (tests)
	 * @param {() => LLMProvider | null} [opts.makeProvider] - lazy env build
	 * @param {number} [opts.maxRounds]
	 * @param {number} [opts.outputBudgetBytes]
	 * @param {() => Promise<string[]>} [opts.listModels] - NIM catalog fetch (tests)
	 * @param {(modelId: string) => LLMProvider} [opts.bindModel] - build a
	 *   provider for an explicit model id (tests)
	 */
	constructor({
		db,
		blobStore = null,
		provider,
		makeProvider,
		maxRounds,
		outputBudgetBytes = CHAT_OUTPUT_BUDGET_BYTES,
		listModels,
		bindModel,
	}) {
		this.db = db;
		/** @type {import("./tools.js").ToolCtx} */
		this.ctx = { db, blobStore };
		this.maxRounds = maxRounds ?? DEFAULT_MAX_ROUNDS;
		this.outputBudgetBytes = outputBudgetBytes;
		/** @type {LLMProvider | null | undefined} */
		this._provider = provider;
		this._makeProvider = makeProvider;
		this._listModels = listModels;
		this._bindModel = bindModel;
		/** @type {{ at: number, ids: string[] } | null} */
		this._modelsCache = null;
	}

	/** @returns {LLMProvider | null} */
	getProvider() {
		if (this._provider === undefined) {
			this._provider = this._makeProvider?.() ?? null;
		}
		return this._provider;
	}

	/** @returns {{ configured: boolean, id?: string, model?: string }} */
	describeProvider() {
		const p = this.getProvider();
		return p === null
			? { configured: false }
			: { configured: true, id: p.id, model: p.model };
	}

	/**
	 * Model catalog of the configured NIM provider, sorted, cached 10 minutes
	 * (the UI hits this on every chat open). Only meaningful for the "nim"
	 * kind — local/cloudflare catalogs live elsewhere.
	 * @returns {Promise<string[]>}
	 */
	async listModels() {
		const ids =
			this._listModels !== undefined
				? await this._listModels()
				: await this.fetchNimModels();
		const sorted = [...ids].sort();
		this._modelsCache = { at: Date.now(), ids: sorted };
		return sorted;
	}

	/**
	 * Default catalog source: NIM's OpenAI-compatible /models endpoint.
	 * @returns {Promise<string[]>}
	 */
	async fetchNimModels() {
		const cfg = providerConfigFromEnv(process.env);
		if (cfg === null || cfg.kind !== "nim") {
			throw new ChatError(
				"models-unavailable",
				"model listing requires the nim provider (BC_LLM_PROVIDER unset or =nim, NVIDIA_API_KEY set)",
			);
		}
		const res = await fetch(`${cfg.baseURL}/models`, {
			headers: { authorization: `Bearer ${cfg.apiKey}` },
			signal: AbortSignal.timeout(15000),
		});
		if (!res.ok) {
			throw new ChatError(
				"models-unavailable",
				`NIM /models answered ${res.status}`,
			);
		}
		const json = /** @type {any} */ (await res.json());
		return (json?.data ?? []).map((/** @type {any} */ m) => String(m.id));
	}

	/**
	 * Switches the active chat model (NIM only — local/cloudflare run one
	 * configured model). The provider is rebuilt immediately; sessions,
	 * history and audit are untouched. The id is not pre-validated against
	 * the catalog — an unknown id surfaces when the model is first called.
	 * @param {string} modelId
	 * @returns {{ configured: boolean, id?: string, model?: string }}
	 */
	setModel(modelId) {
		if (this._bindModel !== undefined) {
			this._provider = this._bindModel(modelId);
		} else {
			const cfg = providerConfigFromEnv(process.env);
			if (cfg === null || cfg.kind !== "nim") {
				throw new ChatError(
					"model-set-unavailable",
					"switching models requires the nim provider (BC_LLM_PROVIDER unset or =nim, NVIDIA_API_KEY set)",
				);
			}
			cfg.model = modelId;
			this._provider = buildProvider(cfg);
		}
		// the switch is a user action on the AI path — audit it like pins
		addAuditEntry(this.db, {
			actor: "user",
			action: "chat-model-set",
			params: JSON.stringify({ model: modelId }),
			resultSummary: this.describeProvider().model ?? "",
		});
		return this.describeProvider();
	}

	/** @returns {boolean} */
	configured() {
		return this.getProvider() !== null;
	}

	/**
	 * @param {{ title?: string }} [opts]
	 * @returns {import("../store/repo.js").ChatSessionRow}
	 */
	createSession(opts = {}) {
		return createChatSession(this.db, { title: opts.title ?? "" });
	}

	/** @returns {import("../store/repo.js").ChatSessionRow[]} */
	listSessions() {
		return listChatSessions(this.db);
	}

	/**
	 * @param {number} sessionId
	 * @returns {{ session: import("../store/repo.js").ChatSessionRow, messages: object[] }}
	 */
	getSession(sessionId) {
		const session = getChatSession(this.db, sessionId);
		if (session === undefined) {
			throw new ChatError("session-not-found", `no chat session ${sessionId}`);
		}
		return {
			session,
			messages: getChatMessages(this.db, sessionId).map(serializeMessage),
		};
	}

	/** @param {number} sessionId @returns {boolean} */
	deleteSession(sessionId) {
		return deleteChatSession(this.db, sessionId);
	}

	/**
	 * Sends one user message and runs the agent loop. Events stream through
	 * `onEvent` (SSE on the REST side); the returned value is the loop's
	 * RunResult. Throws {@link ChatError} for not-configured / not-found.
	 * @param {number} sessionId
	 * @param {{ content: string, pinnedFlowIds?: number[] }} input
	 * @param {{ onEvent?: (event: ChatEvent) => void, signal?: AbortSignal }} [io]
	 * @returns {Promise<import("../../agent/loop.js").RunResult>}
	 */
	async sendMessage(sessionId, input, io = {}) {
		const provider = this.getProvider();
		if (provider === null) {
			throw new ChatError(
				"llm-not-configured",
				"no LLM provider configured (set BC_LLM_PROVIDER + key/model env)",
			);
		}
		const session = getChatSession(this.db, sessionId);
		if (session === undefined) {
			throw new ChatError("session-not-found", `no chat session ${sessionId}`);
		}

		// history first — the new user message is appended after the pins
		const history = buildHistory(getChatMessages(this.db, sessionId));

		const userMessage = addChatMessage(this.db, {
			sessionId,
			role: "user",
			content: input.content,
			pinnedFlowIds: input.pinnedFlowIds,
		});
		addAuditEntry(this.db, {
			actor: "user",
			action: "chat-message",
			params: JSON.stringify({ session_id: sessionId }),
			resultSummary: input.content.slice(0, 80),
		});
		io.onEvent?.({ type: "start", userMessageId: userMessage.id });

		/** @type {object[]} */
		const messages = [...history];
		if (input.pinnedFlowIds !== undefined && input.pinnedFlowIds.length > 0) {
			const parts = input.pinnedFlowIds.map((flowId) => {
				const output = this.runAuditedTool(
					"get_response",
					{ flow_id: flowId, max_bytes: 4096 },
					{ sessionId, auditAction: "chat-pin" },
				);
				return `Flow ${flowId} (pinned by the user):\n${wrapUntrusted(output)}`;
			});
			messages.push({
				role: "user",
				content: `Context the user pinned for the next question:\n\n${parts.join("\n\n")}`,
			});
		}
		messages.push({ role: "user", content: input.content });

		/** @type {{ id: string, name: string, input: unknown, bytes: number }[]} */
		const toolLog = [];
		const result = await runAgent({
			provider,
			system: buildSystemPrompt({ tools: READ_TOOLS }),
			messages,
			tools: READ_TOOLS,
			executors: {
				search_history: (args) =>
					this.runAuditedTool("search_history", args, { sessionId, toolLog }),
				get_response: (args) =>
					this.runAuditedTool("get_response", args, { sessionId, toolLog }),
				get_sitemap: (args) =>
					this.runAuditedTool("get_sitemap", args, { sessionId, toolLog }),
				diff_responses: (args) =>
					this.runAuditedTool("diff_responses", args, { sessionId, toolLog }),
			},
			maxRounds: this.maxRounds,
			outputBudgetBytes: this.outputBudgetBytes,
			onEvent: (event) => {
				if (event.type === "tool-call") {
					toolLog.push({
						id: String(event.id),
						name: String(event.name),
						input: event.input,
						bytes: 0,
					});
				}
				io.onEvent?.(/** @type {ChatEvent} */ (event));
			},
			signal: io.signal,
		});
		// bytes landed in toolLog via the executor wrapper — copy them over
		for (const entry of toolLog) {
			const measured = result.toolCalls.find(
				(t) => t.name === entry.name && t.input === entry.input,
			);
			if (measured !== undefined) entry.bytes = measured.bytes;
		}

		const assistantMessage = addChatMessage(this.db, {
			sessionId,
			role: "assistant",
			content: result.answer,
			toolCalls: toolLog,
			usage: {
				promptTokens: result.promptTokens,
				completionTokens: result.completionTokens,
			},
		});
		io.onEvent?.({
			type: "done",
			messageId: assistantMessage.id,
			usage: {
				promptTokens: result.promptTokens,
				completionTokens: result.completionTokens,
			},
			toolCalls: toolLog,
			rounds: result.rounds,
		});
		return result;
	}

	/**
	 * Validates args against the shared zod schema, runs the executor, and
	 * writes the audit entry every tool call owes the M8 gate.
	 * @param {string} name
	 * @param {unknown} args
	 * @param {{ sessionId: number, auditAction?: string, toolLog?: { id?: string, name?: string, input?: unknown, bytes: number }[] }} meta
	 * @returns {string} JSON tool output
	 */
	runAuditedTool(name, args, meta) {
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
		const bytes = Buffer.byteLength(output);
		if (meta.toolLog !== undefined) {
			const entry = meta.toolLog.find(
				(t) => t.name === name && t.input === args,
			);
			if (entry !== undefined) entry.bytes = bytes;
		}
		addAuditEntry(this.db, {
			// pins are user-initiated reads; tool calls are the agent's
			actor: meta.auditAction === "chat-pin" ? "user" : "agent",
			action: meta.auditAction ?? "chat-tool",
			params: JSON.stringify({
				tool: name,
				args: parsed.data,
				session_id: meta.sessionId,
			}),
			resultSummary: `${bytes} bytes`,
			flowId: flowRefOf(name, parsed.data),
		});
		return output;
	}
}

/**
 * Which flow an audited tool call touched, for audit_log.flow_id.
 * @param {string} name
 * @param {any} args
 * @returns {number | null}
 */
function flowRefOf(name, args) {
	if (name === "get_response") return Number(args?.flow_id) || null;
	if (name === "diff_responses") return Number(args?.flow_id_a) || null;
	return null;
}

/**
 * Rebuilds provider messages from persisted rows. Past assistant tool
 * rounds collapse to a short note — tool outputs are not persisted, and a
 * tool-call message without its tool-result breaks provider pairing.
 * @param {import("../store/repo.js").ChatMessageRow[]} rows
 * @returns {object[]}
 */
function buildHistory(rows) {
	/** @type {object[]} */
	const messages = [];
	for (const row of rows) {
		if (row.role === "user") {
			messages.push({ role: "user", content: row.content });
		} else {
			const calls =
				row.tool_calls === null
					? []
					: /** @type {{ name: string }[]} */ (JSON.parse(row.tool_calls));
			messages.push({
				role: "assistant",
				content:
					row.content !== ""
						? row.content
						: `(previous turn used ${calls.length} tool call(s))`,
			});
		}
	}
	return messages;
}

/**
 * REST-facing message shape: JSON columns parsed, ids/numbers as-is.
 * @param {import("../store/repo.js").ChatMessageRow} row
 */
function serializeMessage(row) {
	return {
		id: row.id,
		ts_ms: row.ts_ms,
		role: row.role,
		content: row.content,
		tool_calls: row.tool_calls === null ? [] : JSON.parse(row.tool_calls),
		usage: row.usage === null ? null : JSON.parse(row.usage),
		pinned_flow_ids:
			row.pinned_flow_ids === null ? [] : JSON.parse(row.pinned_flow_ids),
	};
}
