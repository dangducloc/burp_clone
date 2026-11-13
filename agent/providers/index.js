// LLM providers for the chatbot (M8) — the only place the Vercel AI SDK is
// imported, so SDK API drift stays contained here.
//
// Three provider kinds; two ride @ai-sdk/openai-compatible (the plan's
// "one cloud + one local" requirement), the third is a plain fetch client:
//   - "nim":        NVIDIA NIM (build.nvidia.com) — S1's best model was
//                   z-ai/glm-5.3-flash here
//   - "local":      any OpenAI-compatible local server (Ollama, LM Studio, …)
//   - "cloudflare": Workers AI's /ai/v1 endpoint — REJECTS the AI SDK's
//                   array-part message contents (400 "'array' not in
//                   'string'", found by the M8 eval), so it gets a fetch
//                   client that converts to plain-string messages itself,
//                   like the S1 spike did (spikes/s1_chatbot_har/provider.mjs,
//                   deleted 2026-11-12)
//
// Configuration comes from the environment: .env is loaded by `bc` itself
// (engine/bin/bc.js calls process.loadEnvFile), spike scripts may still use
// node --env-file. Provider requests carry a hard timeout (S1 lesson: NIM
// models hung past 120 s that day).
//
//   BC_LLM_PROVIDER      "nim" (default) | "local" | "cloudflare"
//   NVIDIA_API_KEY       NIM key (the misspelled NVDIA_NIM_API_KEY in .env
//                        is tolerated as a fallback, same as the spike)
//   BC_NIM_BASE_URL      default https://integrate.api.nvidia.com/v1
//   BC_NIM_MODEL         default z-ai/glm-5.3-flash
//   BC_LOCAL_BASE_URL    default http://127.0.0.1:11434/v1 (Ollama)
//   BC_LOCAL_API_KEY     optional (most local servers want none)
//   BC_LOCAL_MODEL       required for "local" — e.g. qwen3:8b
//   CLOUDFLARE_ACCOUNT_ID + CLOUDFLARE_API_TOKEN   required for "cloudflare"
//   BC_CF_BASE_URL       default .../accounts/<id>/ai/v1 (derived from the id)
//   BC_CF_MODEL          default @cf/openai/gpt-oss-120b
//   BC_LLM_TIMEOUT_MS    default 120000
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
// ai v7 renamed v5's stepCountIs → isStepCount (verified against the
// installed ai@7.0.166 d.ts)
import { isStepCount, streamText, tool } from "ai";
import { z } from "zod";

const NIM_DEFAULT_BASE_URL = "https://integrate.api.nvidia.com/v1";
const NIM_DEFAULT_MODEL = "z-ai/glm-5.3-flash";
const LOCAL_DEFAULT_BASE_URL = "http://127.0.0.1:11434/v1";
const CF_DEFAULT_MODEL = "@cf/openai/gpt-oss-120b";
// 120 s (the S1 anti-hang bound) is too tight for reasoning models —
// deepseek-v4.1-flash legitimately ran past it mid-chat with a 15.7 KB
// tool result in context (Playwright retest 2026-11-11). 5 min still
// bounds hangs; BC_LLM_TIMEOUT_MS overrides per deployment.
const DEFAULT_TIMEOUT_MS = 300000;

/**
 * Provider kinds the chat can run on, all OpenAI-compatible:
 *   - "nim":        NVIDIA NIM (build.nvidia.com)
 *   - "local":      any OpenAI-compatible local server (Ollama, LM Studio, …)
 *   - "cloudflare": Workers AI's /ai/v1 endpoint
 * @typedef {"nim" | "local" | "cloudflare"} ProviderKind
 */

/**
 * Builds the config for an explicit kind + model, independent of which
 * provider BC_LLM_PROVIDER selects — this is what runtime switching uses.
 * A missing key/model yields null (the provider is not usable); `model` is
 * optional so callers can list a catalog before any model is chosen.
 * @param {ProviderKind} kind
 * @param {string | undefined} model - explicit model id (overrides env)
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ kind: ProviderKind, id: string, model: string | undefined, baseURL: string, apiKey: string, timeoutMs: number } | null}
 */
export function buildProviderConfig(kind, model, env = process.env) {
	const timeoutMs = Number(env.BC_LLM_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS;
	if (kind === "local") {
		const m = model ?? env.BC_LOCAL_MODEL;
		if (!m) return null;
		return {
			kind,
			id: "local",
			model: m,
			baseURL: env.BC_LOCAL_BASE_URL ?? LOCAL_DEFAULT_BASE_URL,
			apiKey: env.BC_LOCAL_API_KEY ?? "",
			timeoutMs,
		};
	}
	if (kind === "cloudflare") {
		// Workers AI's OpenAI-compatible endpoint; same shape as the S1
		// spike's cloudflare provider (spikes/s1_chatbot_har/provider.mjs,
		// deleted 2026-11-12)
		const account = env.CLOUDFLARE_ACCOUNT_ID;
		const apiKey = env.CLOUDFLARE_API_TOKEN;
		if (!account || !apiKey) return null;
		return {
			kind,
			id: "cloudflare",
			model: model ?? env.BC_CF_MODEL ?? CF_DEFAULT_MODEL,
			baseURL:
				env.BC_CF_BASE_URL ??
				`https://api.cloudflare.com/client/v4/accounts/${account}/ai/v1`,
			apiKey,
			timeoutMs,
		};
	}
	if (kind === "nim") {
		const apiKey = env.NVIDIA_API_KEY ?? env.NVDIA_NIM_API_KEY;
		if (!apiKey) return null;
		return {
			kind,
			id: "nim",
			model: model ?? env.BC_NIM_MODEL ?? NIM_DEFAULT_MODEL,
			baseURL: env.NIM_BASE_URL ?? env.BC_NIM_BASE_URL ?? NIM_DEFAULT_BASE_URL,
			apiKey,
			timeoutMs,
		};
	}
	return null;
}

/**
 * Just the endpoint (base URL + key) of a provider — enough to list its
 * model catalog, which needs no model id. Null when the provider's keys
 * are missing.
 * @param {ProviderKind} kind
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ baseURL: string, apiKey: string } | null}
 */
export function providerEndpoint(kind, env = process.env) {
	const cfg = buildProviderConfig(kind, undefined, env);
	if (cfg === null) return null;
	return { baseURL: cfg.baseURL, apiKey: cfg.apiKey };
}

/**
 * Reads the provider configuration from the environment (BC_LLM_PROVIDER
 * selects the kind; the kind's own env vars supply key/model).
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {ReturnType<typeof buildProviderConfig>}
 *   null when the selected provider is not usable (missing key / model)
 */
export function providerConfigFromEnv(env = process.env) {
	const kind =
		env.BC_LLM_PROVIDER === "local" || env.BC_LLM_PROVIDER === "cloudflare"
			? env.BC_LLM_PROVIDER
			: "nim";
	return buildProviderConfig(kind, undefined, env);
}

/**
 * Converts the loop's ModelMessage shapes to plain-string chat-completions
 * messages — the only shape Cloudflare's /ai/v1 accepts (it 400s on the AI
 * SDK's array-part contents). Returns one wire message per tool result
 * (OpenAI semantics: a tool message answers exactly one tool_call_id).
 * @param {any} m
 * @returns {any[]}
 */
function toWireMessages(m) {
	if (m.role === "assistant" && Array.isArray(m.content)) {
		const text = m.content
			.filter((/** @type {any} */ p) => p.type === "text")
			.map((/** @type {any} */ p) => p.text)
			.join("");
		const toolCalls = m.content
			.filter((/** @type {any} */ p) => p.type === "tool-call")
			.map((/** @type {any} */ p) => ({
				id: String(p.toolCallId),
				type: "function",
				function: {
					name: String(p.toolName),
					arguments: JSON.stringify(p.input ?? {}),
				},
			}));
		return [
			{
				role: "assistant",
				// the endpoint wants a STRING even for pure tool-call turns —
				// content: null 400s ("'string' not in 'null'", M8 eval probe)
				content: text,
				...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
			},
		];
	}
	if (m.role === "tool" && Array.isArray(m.content)) {
		return m.content.map((/** @type {any} */ r) => ({
			role: "tool",
			tool_call_id: String(r.toolCallId),
			content: String(r.output?.value ?? ""),
		}));
	}
	// system / user with plain string content pass through unchanged
	return [m];
}

/**
 * Salvages gpt-oss "harmony" channel output that Cloudflare's /ai/v1
 * endpoint fails to parse (M8 eval finding): the model's final answer leaks
 * into content wrapped in channel markers ("<|channel|>analysis…",
 * "<|start|>assistant…<|message|>…") and intended tool calls leak as raw
 * text ("to=functions NAME{…}<|call|>"). Conservative: content without
 * harmony markers is returned untouched, and leaked tool calls are only
 * salvaged when the endpoint surfaced none (avoids double execution).
 * @param {string} content
 * @param {boolean} hasToolCalls
 * @returns {{ text: string, toolCalls: Array<{ id: string, name: string, input: any }> }}
 */
export function salvageHarmony(content, hasToolCalls) {
	/** @type {Array<{ id: string, name: string, input: any }>} */
	const salvaged = [];
	let text = content ?? "";
	if (!hasToolCalls) {
		// mangled forms seen in the M8 eval: "to=functions.NAME{…}<|call|>"
		// and "to=functions NAME commentary json {…}<|call|>"
		const rx =
			/to=functions[.\s]+([A-Za-z0-9_]+)[\s\S]*?(\{[\s\S]*?\})\s*<\|call\|>/g;
		for (const m of text.matchAll(rx)) {
			try {
				salvaged.push({
					id: `salvaged-${salvaged.length + 1}`,
					name: m[1],
					input: JSON.parse(m[2]),
				});
			} catch {
				// malformed arguments JSON — leave it in the text
			}
		}
		if (salvaged.length > 0) text = "";
	}
	// final-answer extraction, most-specific marker first
	const startIdx = text.lastIndexOf("<|start|>");
	const msgIdx = text.lastIndexOf("<|message|>");
	const endIdx = text.lastIndexOf("<|end|>");
	if (startIdx !== -1) {
		text = text.slice(startIdx + "<|start|>".length);
		// "<|channel|>final<|message|>" or mangled "assistantcommentary{…" —
		// keep everything after a message marker, else after the channel word
		const innerMsg = text.lastIndexOf("<|message|>");
		if (innerMsg !== -1) text = text.slice(innerMsg + "<|message|>".length);
		else text = text.replace(/^assistant[a-z]*[:]?/, "");
	} else if (msgIdx !== -1) {
		text = text.slice(msgIdx + "<|message|>".length);
	} else if (endIdx !== -1) {
		text = text.slice(endIdx + "<|end|>".length);
	}
	text = text.replaceAll(/<\|[^|]*\|>/g, "").trim();
	return { text, toolCalls: salvaged };
}

/**
 * Makes provider HTTP failures actionable in the chat banner: a 404 from a
 * model-invocation endpoint almost always means the ACCOUNT cannot use that
 * model (NIM lists catalog entries the account has not enabled — the M8
 * retest hit this with kimi-k2.6), which otherwise surfaces as a bare
 * "Not Found" and reads like a broken route.
 * @param {unknown} err
 * @param {{ id: string, model: string }} config
 * @returns {Error}
 */
export function enrichProviderError(err, config) {
	const e = /** @type {any} */ (err);
	const status = e?.statusCode ?? e?.status;
	if (status === 404) {
		return new Error(
			`model "${config.model}" is not available on ${config.id} (404) — enable it for this account or pick another model`,
		);
	}
	return err instanceof Error ? err : new Error(String(err));
}

/**
 * Cloudflare Workers AI provider over its OpenAI-compatible endpoint — plain
 * fetch, non-streaming (see the module header for why the AI SDK can't be
 * used here). Implements the same single-step LLMProvider contract as the
 * SDK-based providers.
 * @param {{ id: string, model: string, baseURL: string, apiKey: string, timeoutMs: number }} config
 * @returns {import("../loop.js").LLMProvider}
 */
function makeCloudflareProvider(config) {
	return {
		id: config.id,
		model: config.model,
		/**
		 * @param {{
		 *   messages: object[],
		 *   tools: import("../tools_schema.js").ToolDef[],
		 *   onDelta?: (text: string) => void,
		 *   signal?: AbortSignal,
		 * }} req
		 * @returns {Promise<import("../loop.js").StepResult>}
		 */
		async respond({ messages, tools, onDelta, signal }) {
			const body = /** @type {Record<string, unknown>} */ ({
				model: config.model,
				messages: messages.flatMap((/** @type {any} */ m) => toWireMessages(m)),
				stream: false,
			});
			// the endpoint rejects `tools: []` — omit the field entirely instead
			if (tools.length > 0) {
				body.tools = tools.map((t) => ({
					type: "function",
					function: {
						name: t.name,
						description: t.description,
						parameters: z.toJSONSchema(t.parameters),
					},
				}));
				body.tool_choice = "auto";
			}
			const timeout = AbortSignal.timeout(config.timeoutMs);
			const res = await fetch(`${config.baseURL}/chat/completions`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `Bearer ${config.apiKey}`,
				},
				body: JSON.stringify(body),
				signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
			});
			const text = await res.text();
			if (!res.ok) {
				throw enrichProviderError(
					Object.assign(
						new Error(`cloudflare ${res.status}: ${text.slice(0, 400)}`),
						{
							status: res.status,
						},
					),
					config,
				);
			}
			const json = /** @type {any} */ (JSON.parse(text));
			const choice = json.choices?.[0]?.message ?? {};
			const toolCalls = (choice.tool_calls ?? []).map(
				(/** @type {any} */ c) => {
					let input = {};
					try {
						input = JSON.parse(c.function?.arguments ?? "{}");
					} catch {
						// malformed arguments JSON — the loop reports it as a tool error
						input = {};
					}
					return {
						id: String(c.id),
						name: String(c.function?.name),
						input,
					};
				},
			);
			const answer = typeof choice.content === "string" ? choice.content : "";
			const salvaged = salvageHarmony(answer, toolCalls.length > 0);
			const finalCalls =
				salvaged.toolCalls.length > 0 ? salvaged.toolCalls : toolCalls;
			const finalText = salvaged.toolCalls.length > 0 ? "" : salvaged.text;
			if (finalText !== "") onDelta?.(finalText);
			return {
				text: finalText,
				toolCalls: finalCalls,
				usage: {
					promptTokens: Number(json.usage?.prompt_tokens ?? 0),
					completionTokens: Number(json.usage?.completion_tokens ?? 0),
				},
			};
		},
	};
}

/**
 * Builds a provider over an OpenAI-compatible endpoint. The provider exposes
 * single-step semantics (see the LLMProvider typedef in ../loop.js); the
 * multi-round behavior lives in the loop. Tools are offered without
 * executors, so the SDK returns the model's tool calls without running
 * anything — execution is the loop's job.
 * @param {{ kind: string, id: string, model: string, baseURL: string, apiKey: string, timeoutMs: number }} config
 * @returns {import("../loop.js").LLMProvider}
 */
export function makeProvider(config) {
	if (config.kind === "cloudflare") {
		return makeCloudflareProvider(config);
	}
	const openai = createOpenAICompatible({
		name: config.id,
		baseURL: config.baseURL,
		apiKey: config.apiKey,
		// token counting: ask OpenAI-compatible servers for the final usage
		// chunk (vLLM/SGLang/Ollama all support stream_options.include_usage);
		// without this NIM streams report 0+0 tokens
		includeUsage: true,
	});
	const model = openai.chatModel(config.model);
	return {
		id: config.id,
		model: config.model,
		/**
		 * @param {{
		 *   messages: object[],
		 *   tools: import("../tools_schema.js").ToolDef[],
		 *   onDelta?: (text: string) => void,
		 *   signal?: AbortSignal,
		 * }} req
		 * @returns {Promise<import("../loop.js").StepResult>}
		 */
		async respond({ messages, tools, onDelta, signal }) {
			/** @type {Record<string, unknown>} */
			const aiTools = {};
			for (const t of tools) {
				aiTools[t.name] = tool({
					description: t.description,
					inputSchema: t.parameters,
				});
			}
			// both the client's abort and the per-call timeout apply — NIM
			// models have hung past the timeout before (S1 lesson)
			const timeout = AbortSignal.timeout(config.timeoutMs);
			// ai v7: the system prompt travels in `instructions` — a system
			// message inside `messages` is rejected at runtime. The loop
			// always prepends exactly one, so split it back out here.
			const [first, ...rest] = /** @type {Array<any>} */ (messages);
			const hasSystem = first !== undefined && first.role === "system";
			const res = streamText({
				model,
				instructions: hasSystem ? String(first.content) : undefined,
				messages: /** @type {any} */ (hasSystem ? rest : messages),
				tools: /** @type {any} */ (aiTools),
				// tools have no execute functions, so the model's tool calls end
				// the step — the cap just makes that explicit
				stopWhen: isStepCount(1),
				abortSignal: signal ? AbortSignal.any([signal, timeout]) : timeout,
			});
			for await (const part of res.fullStream) {
				if (part.type === "text-delta") {
					onDelta?.(part.text);
				} else if (part.type === "error") {
					const err = /** @type {any} */ (part).error;
					throw enrichProviderError(err, config);
				}
			}
			const text = await res.text;
			const calls = await res.toolCalls;
			const usage = await res.totalUsage;
			const u = /** @type {any} */ (usage);
			return {
				text,
				toolCalls: calls.map((c) => {
					const call = /** @type {any} */ (c);
					return {
						id: String(call.toolCallId),
						name: String(call.toolName),
						input: call.input,
					};
				}),
				usage: {
					promptTokens: Number(u?.inputTokens ?? 0),
					completionTokens: Number(u?.outputTokens ?? 0),
				},
			};
		},
	};
}

/**
 * Convenience used by the engine: env → provider, or null when unconfigured.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {import("../loop.js").LLMProvider | null}
 */
export function makeProviderFromEnv(env = process.env) {
	const config = providerConfigFromEnv(env);
	if (config === null) return null;
	const { model } = config;
	if (model === undefined) return null;
	// model re-pinned so checkJs sees a string after the undefined guard
	return makeProvider({ ...config, model });
}
