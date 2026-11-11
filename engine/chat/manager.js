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

import { assertWriteAllowed, hashConfirmedRequest } from "../../agent/guard.js";
import {
	DEFAULT_MAX_ROUNDS,
	runAgent,
	wrapUntrusted,
} from "../../agent/loop.js";
import { buildSystemPrompt } from "../../agent/prompts/index.js";
import {
	makeProvider as buildProvider,
	buildProviderConfig,
	providerEndpoint,
} from "../../agent/providers/index.js";
import {
	findToolDef,
	findWriteToolDef,
	READ_TOOLS,
	WRITE_TOOLS,
} from "../../agent/tools_schema.js";
import { sendRaw } from "../pipeline/sender.js";
import {
	addAuditEntry,
	addChatMessage,
	bumpChatSessionWriteUsed,
	createChatSession,
	deleteChatSession,
	getChatMessages,
	getChatSession,
	listChatSessions,
} from "../store/repo.js";
import { Confirmations } from "./confirmations.js";
import { EXECUTORS } from "./tools.js";

/** @typedef {import("../../agent/loop.js").LLMProvider} LLMProvider */
/** @typedef {import("../../agent/providers/index.js").ProviderKind} ProviderKind */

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
 * @property {"start" | "round" | "delta" | "tool-call" | "tool-result" | "confirmation-request" | "done"} type
 * @property {number} [userMessageId]
 * @property {number} [messageId]
 * @property {number} [round]
 * @property {string} [text]
 * @property {string} [id]
 * @property {string} [name]
 * @property {unknown} [input]
 * @property {number} [bytes]
 * @property {string} [hash] - sha256 of the bytes a confirmation covers
 * @property {any} [preview] - { requestLine, host, scheme, port, head } of a pending write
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
	 * @param {(kind: ProviderKind) => Promise<string[]>} [opts.listProviderModels]
	 *   per-kind catalog fetch (tests)
	 * @param {(kind: ProviderKind, modelId: string) => LLMProvider} [opts.bindProvider]
	 *   build a provider for an explicit kind + model (tests)
	 * @param {() => Record<ProviderKind, boolean>} [opts.providerAvailability]
	 * @param {(opts: { raw: Buffer, scheme: "http" | "https", port?: number, timeoutMs?: number }) => Promise<{ flowId: number, status: number | null }>} [opts.sendRawImpl]
	 *   send implementation for the write tool (tests inject a fake)
	 */
	constructor({
		db,
		blobStore = null,
		provider,
		makeProvider,
		maxRounds,
		outputBudgetBytes = CHAT_OUTPUT_BUDGET_BYTES,
		listProviderModels,
		bindProvider,
		providerAvailability,
		sendRawImpl,
	}) {
		this.db = db;
		/** @type {import("./tools.js").ToolCtx} */
		this.ctx = { db, blobStore };
		this.maxRounds = maxRounds ?? DEFAULT_MAX_ROUNDS;
		this.outputBudgetBytes = outputBudgetBytes;
		/** @type {LLMProvider | null | undefined} */
		this._provider = provider;
		this._makeProvider = makeProvider;
		this._listProviderModels = listProviderModels;
		this._bindProvider = bindProvider;
		this._providerAvailability = providerAvailability;
		/** @type {Map<ProviderKind, { at: number, ids: string[] }>} */
		this._modelsCaches = new Map();
		/** Pending write confirmations (M11) — in-memory conversation state. */
		this.confirmations = new Confirmations();
		/** Send implementation for the write tool (tests inject a fake). */
		/** @type {(opts: { raw: Buffer, scheme: "http" | "https", port?: number, timeoutMs?: number }) => Promise<{ flowId: number, status: number | null }>} */
		this._sendRaw =
			sendRawImpl ??
			((opts) =>
				sendRaw({
					db: this.db,
					blobStore: this.ctx.blobStore,
					raw: opts.raw,
					source: "agent",
					scheme: opts.scheme,
					...(opts.port !== undefined ? { port: opts.port } : {}),
					...(opts.timeoutMs !== undefined
						? { timeoutMs: opts.timeoutMs }
						: {}),
				}));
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
	 * Which provider kinds are usable right now (their keys/config exist in
	 * the env). Reachability of a local server is only known when its
	 * catalog is fetched.
	 * @returns {Record<ProviderKind, boolean>}
	 */
	providerAvailability() {
		if (this._providerAvailability !== undefined) {
			return this._providerAvailability();
		}
		return {
			nim: buildProviderConfig("nim", undefined, process.env) !== null,
			local: buildProviderConfig("local", undefined, process.env) !== null,
			cloudflare:
				buildProviderConfig("cloudflare", undefined, process.env) !== null,
		};
	}

	/**
	 * Model catalog of one provider kind, sorted, cached 10 minutes per kind
	 * (the UI hits this on every chat open and provider switch).
	 * @param {import("../../agent/providers/index.js").ProviderKind} kind
	 * @returns {Promise<string[]>}
	 */
	async listProviderModels(kind) {
		const ids =
			this._listProviderModels !== undefined
				? await this._listProviderModels(kind)
				: await this.fetchProviderModels(kind);
		// sorted for every source — injected catalogs render sorted too
		const sorted = [...ids].sort();
		this._modelsCaches.set(kind, { at: Date.now(), ids: sorted });
		return sorted;
	}

	/**
	 * Default catalog source: the provider's OpenAI-compatible /models.
	 * @param {import("../../agent/providers/index.js").ProviderKind} kind
	 * @returns {Promise<string[]>}
	 */
	async fetchProviderModels(kind) {
		const endpoint = providerEndpoint(kind, process.env);
		if (endpoint === null) {
			throw new ChatError(
				"models-unavailable",
				`provider ${kind} is not configured (missing key/model env)`,
			);
		}
		const res = await fetch(`${endpoint.baseURL}/models`, {
			headers: { authorization: `Bearer ${endpoint.apiKey}` },
			signal: AbortSignal.timeout(15000),
		});
		if (!res.ok) {
			throw new ChatError(
				"models-unavailable",
				`${kind} /models answered ${res.status}`,
			);
		}
		const json = /** @type {any} */ (await res.json());
		return (json?.data ?? []).map((/** @type {any} */ m) => String(m.id));
	}

	/**
	 * Switches the active chat provider and model at runtime. The provider
	 * is rebuilt immediately; sessions, history and audit are untouched.
	 * The id is not pre-validated against the catalog — an unknown id
	 * surfaces when the model is first called.
	 * @param {import("../../agent/providers/index.js").ProviderKind} kind
	 * @param {string} modelId
	 * @returns {{ configured: boolean, id?: string, model?: string }}
	 */
	setProvider(kind, modelId) {
		if (this._bindProvider !== undefined) {
			this._provider = this._bindProvider(kind, modelId);
		} else {
			const cfg = buildProviderConfig(kind, modelId, process.env);
			if (cfg === null) {
				throw new ChatError(
					"provider-unavailable",
					`provider ${kind} is not configured (missing key/model env)`,
				);
			}
			const { model } = cfg;
			if (model === undefined) {
				throw new ChatError(
					"provider-unavailable",
					`provider ${kind} needs a model id`,
				);
			}
			// model re-pinned so checkJs sees a string after the guard
			this._provider = buildProvider({ ...cfg, model });
		}
		// the switch is a user action on the AI path — audit it like pins
		addAuditEntry(this.db, {
			actor: "user",
			action: "chat-model-set",
			params: JSON.stringify({ provider: kind, model: modelId }),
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
		// M11: write mode unlocks the send_request tool for this session.
		// Enforcement re-reads the row at execution time — a mode flip
		// mid-turn takes effect on the next tool call.
		const writeMode = session.mode === "write";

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
			// write mode (M11) unlocks the send_request write tool; read-only
			// sessions never see it — enforcement lives here, not in prompts
			system: buildSystemPrompt({
				tools: writeMode ? [...READ_TOOLS, ...WRITE_TOOLS] : READ_TOOLS,
			}),
			messages,
			tools: writeMode ? [...READ_TOOLS, ...WRITE_TOOLS] : READ_TOOLS,
			executors: {
				search_history: (args) =>
					this.runAuditedTool("search_history", args, { sessionId, toolLog }),
				get_response: (args) =>
					this.runAuditedTool("get_response", args, { sessionId, toolLog }),
				get_sitemap: (args) =>
					this.runAuditedTool("get_sitemap", args, { sessionId, toolLog }),
				diff_responses: (args) =>
					this.runAuditedTool("diff_responses", args, { sessionId, toolLog }),
				...(writeMode
					? {
							send_request: (args, call) =>
								this.runSendRequest(args, {
									sessionId,
									toolCallId: String(call?.id ?? ""),
									io,
								}),
						}
					: {}),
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

	/**
	 * The M11 write tool. Gate order (ADR-7, engine-side):
	 *   1. session mode + write budget (agent/guard.js, fresh row read)
	 *   2. user confirmation — the turn PAUSES until the decision endpoint
	 *      resolves it (timeout / turn-abort auto-deny)
	 *   3. the session must still be in write mode at decision time
	 *   4. the approved hash must match the bytes actually sent
	 * Out-of-scope targets are refused inside the shared sender (ADR-9) —
	 * an approval never overrides scope.
	 * @param {unknown} input
	 * @param {{ sessionId: number, toolCallId: string, io: { onEvent?: (e: any) => void, signal?: AbortSignal } }} meta
	 * @returns {Promise<string>} JSON tool output
	 */
	async runSendRequest(input, { sessionId, toolCallId, io }) {
		const def = findWriteToolDef("send_request");
		if (def === undefined) {
			return JSON.stringify({ error: "unknown tool: send_request" });
		}
		const parsed = def.parameters.safeParse(input ?? {});
		if (!parsed.success) {
			return JSON.stringify({
				error: "invalid-tool-args",
				message: parsed.error.message,
			});
		}
		const args = parsed.data;
		const raw = Buffer.from(args.request_b64, "base64");
		const hash = hashConfirmedRequest(raw);

		// gate 1: mode + budget, read fresh — a mode flip mid-turn applies
		// to the next tool call
		const session = getChatSession(this.db, sessionId);
		try {
			assertWriteAllowed({
				mode: session?.mode ?? "readonly",
				writeUsed: session?.write_used ?? 0,
				writeLimit: session?.write_limit ?? 0,
				confirmedHash: hash,
				presentedHash: hash,
			});
		} catch (err) {
			const guardErr = /** @type {any} */ (err);
			addAuditEntry(this.db, {
				actor: "agent",
				action: "chat-write-refused",
				params: JSON.stringify({
					session_id: sessionId,
					reason: guardErr.code ?? "write-refused",
				}),
				resultSummary: guardErr.message,
				confirmedHash: hash,
			});
			return JSON.stringify({
				error: guardErr.code ?? "write-refused",
				message: guardErr.message,
			});
		}

		// gate 2: the user decides — the agent turn blocks until they do.
		// The turn's signal rides along: Stop / a dropped SSE auto-denies
		// the parked write (a stale card must never send later).
		const { id: confirmationId, decision } = this.confirmations.create(
			{
				sessionId,
				raw,
				scheme: args.scheme,
				port: args.port,
				hash,
			},
			undefined,
			io.signal,
		);
		io.onEvent?.({
			type: "confirmation-request",
			id: confirmationId,
			toolCallId,
			hash,
			preview: previewOf(raw, args),
		});
		const decisionResult = await decision;
		if (!decisionResult.approved) {
			addAuditEntry(this.db, {
				actor: "user",
				action: "chat-write-denied",
				params: JSON.stringify({
					session_id: sessionId,
					confirmation_id: confirmationId,
				}),
				resultSummary: decisionResult.reason ?? "declined by the user",
				confirmedHash: hash,
			});
			return JSON.stringify({
				error: "confirmation-denied",
				reason: decisionResult.reason ?? "declined by the user",
			});
		}

		// gate 4: re-read the session row — a mode flip back to read-only
		// while the card was up stands; approval does not resurrect write
		const fresh = getChatSession(this.db, sessionId);
		if ((fresh?.mode ?? "readonly") !== "write") {
			addAuditEntry(this.db, {
				actor: "agent",
				action: "chat-write-refused",
				params: JSON.stringify({
					session_id: sessionId,
					confirmation_id: confirmationId,
					reason: "read-only-at-decision",
				}),
				resultSummary: "session left write mode while the confirmation was up",
				confirmedHash: hash,
			});
			return JSON.stringify({
				error: "read-only-session",
				message: "the session left write mode before the approval landed",
			});
		}

		// gate 5: the approved hash must still match the bytes about to fly —
		// audit_log.confirmed_hash records exactly what was approved
		addAuditEntry(this.db, {
			actor: "user",
			action: "chat-write-approved",
			approvedBy: "user",
			params: JSON.stringify({
				session_id: sessionId,
				confirmation_id: confirmationId,
			}),
			resultSummary: previewOf(raw, args).requestLine,
			confirmedHash: hash,
		});
		// the sender still owns the last word — an approved request can still
		// be refused (ADR-9 tier-2 scope block, timeout, connection refused)
		let sent;
		try {
			sent = await this._sendRaw({
				raw,
				scheme: args.scheme,
				port: args.port,
				timeoutMs: args.timeout_ms,
			});
		} catch (err) {
			addAuditEntry(this.db, {
				actor: "agent",
				action: "chat-write-failed",
				params: JSON.stringify({
					session_id: sessionId,
					confirmation_id: confirmationId,
					confirmed_hash: hash,
				}),
				resultSummary: err instanceof Error ? err.message : String(err),
				confirmedHash: hash,
			});
			return JSON.stringify({
				error: "send-failed",
				message: err instanceof Error ? err.message : String(err),
				confirmed_hash: hash,
			});
		}
		const { flowId, status } = sent;
		bumpChatSessionWriteUsed(this.db, sessionId);
		addAuditEntry(this.db, {
			actor: "agent",
			action: "chat-write-sent",
			params: JSON.stringify({
				session_id: sessionId,
				flow_id: flowId,
				confirmed_hash: hash,
			}),
			resultSummary: `flow ${flowId} · status ${status ?? "—"}`,
			confirmedHash: hash,
			flowId,
		});
		return JSON.stringify({
			flow_id: flowId,
			status: status ?? null,
			confirmed_hash: hash,
		});
	}

	/**
	 * Pending write confirmations of one session (for reconnecting UIs).
	 * Carries the same preview the confirmation-request event showed, so a
	 * card missed mid-stream (reload) can still be decided.
	 * @param {number} sessionId
	 * @returns {{ id: string, hash: string, preview: ReturnType<typeof previewOf> }[]}
	 */
	listConfirmations(sessionId) {
		const out = [];
		for (const [id, entry] of this.confirmations.pending) {
			if (entry.sessionId !== sessionId) continue;
			out.push({
				id,
				hash: entry.hash,
				preview: previewOf(entry.raw, {
					scheme: entry.scheme,
					port: entry.port,
				}),
			});
		}
		return out;
	}

	/**
	 * Resolves a pending confirmation (the decision endpoint). Unknown or
	 * expired ids return false — the awaiting tool call resolves itself via
	 * its timeout.
	 * @param {string} id
	 * @param {boolean} approved
	 * @returns {boolean}
	 */
	decideConfirmation(id, approved) {
		return this.confirmations.decide(id, approved);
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
 * Human-facing summary of the exact bytes a confirmation covers: request
 * line + Host, with the full head available for the confirmation card.
 * Lenient by design — the agent may write malformed requests and the card
 * must still render what will fly.
 * @param {Buffer} raw
 * @param {{ scheme: "http" | "https", port?: number }} args
 * @returns {{ requestLine: string, host: string, scheme: string, port: number | undefined, head: string }}
 */
function previewOf(raw, args) {
	const text = raw.toString("latin1");
	const head = text.split("\r\n\r\n")[0] ?? "";
	const lines = head.split("\r\n");
	const requestLine = lines[0] ?? "";
	const hostLine = lines.find((x) => /^host:/i.test(x));
	return {
		requestLine,
		host: hostLine?.slice(5).trim() ?? "",
		scheme: args.scheme,
		port: args.port,
		head: head.slice(0, 4096),
	};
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
