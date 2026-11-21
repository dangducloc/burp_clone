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
import {
	enrichProviderError,
	makeCloudflareProvider,
	salvageHarmony,
} from "./cloudflare.js";

// the Cloudflare provider and its two shape fixes live in ./cloudflare.js;
// re-exported so `agent/providers/index.js` stays the single import surface
export { enrichProviderError, makeCloudflareProvider, salvageHarmony };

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
