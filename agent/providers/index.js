// LLM providers for the chatbot (M8) — the only place the Vercel AI SDK is
// imported, so SDK API drift stays contained here.
//
// Two provider kinds, both riding @ai-sdk/openai-compatible (the plan's
// "one cloud + one local" requirement):
//   - "nim":        NVIDIA NIM (build.nvidia.com) — S1's best model was
//                   z-ai/glm-5.3-flash here
//   - "local":      any OpenAI-compatible local server (Ollama, LM Studio, …)
//
// A third kind, "cloudflare" (Workers AI), lived here from 2026-11-11 to
// 2026-11-21 and was removed (ADR-21): the free-tier quota made it a poor
// daily driver and the gpt-oss harmony channel kept needing endpoint-specific
// salvage patches. Its eval history survives in PLAN.md.
//
// Configuration comes from the environment: .env is loaded by `bc` itself
// (engine/bin/bc.js calls process.loadEnvFile), spike scripts may still use
// node --env-file. Provider requests carry a hard timeout (S1 lesson: NIM
// models hung past 120 s that day).
//
//   BC_LLM_PROVIDER      "nim" (default) | "local"
//   NVIDIA_API_KEY       NIM key (the misspelled NVDIA_NIM_API_KEY in .env
//                        is tolerated as a fallback, same as the spike)
//   BC_NIM_BASE_URL      default https://integrate.api.nvidia.com/v1
//   BC_NIM_MODEL         default z-ai/glm-5.3-flash
//   BC_LOCAL_BASE_URL    default http://127.0.0.1:11434/v1 (Ollama)
//   BC_LOCAL_API_KEY     optional (most local servers want none)
//   BC_LOCAL_MODEL       required for "local" — e.g. qwen3:8b
//   BC_LLM_TIMEOUT_MS    default 120000
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
// ai v7 renamed v5's stepCountIs → isStepCount (verified against the
// installed ai@7.0.166 d.ts)
import { isStepCount, streamText, tool } from "ai";

const NIM_DEFAULT_BASE_URL = "https://integrate.api.nvidia.com/v1";
const NIM_DEFAULT_MODEL = "z-ai/glm-5.3-flash";
const LOCAL_DEFAULT_BASE_URL = "http://127.0.0.1:11434/v1";
// 120 s (the S1 anti-hang bound) is too tight for reasoning models —
// deepseek-v4.1-flash legitimately ran past it mid-chat with a 15.7 KB
// tool result in context (Playwright retest 2026-11-11). 5 min still
// bounds hangs; BC_LLM_TIMEOUT_MS overrides per deployment.
const DEFAULT_TIMEOUT_MS = 300000;

/**
 * Provider kinds the chat can run on, all OpenAI-compatible:
 *   - "nim":        NVIDIA NIM (build.nvidia.com)
 *   - "local":      any OpenAI-compatible local server (Ollama, LM Studio, …)
 * @typedef {"nim" | "local"} ProviderKind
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
	const kind = env.BC_LLM_PROVIDER === "local" ? "local" : "nim";
	return buildProviderConfig(kind, undefined, env);
}

/**
 * Makes provider HTTP failures actionable in the chat banner: a 404 from a
 * model-invocation endpoint almost always means the ACCOUNT cannot use that
 * model (NIM lists catalog entries the account has not enabled — the M8
 * retest hit this with kimi-k2.6), which otherwise surfaces as a bare
 * "Not Found" and reads like a broken route. Lived in the removed cloudflare
 * provider until ADR-21; the SDK providers use it too.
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
 * Builds a provider over an OpenAI-compatible endpoint. The provider exposes
 * single-step semantics (see the LLMProvider typedef in ../loop.js); the
 * multi-round behavior lives in the loop. Tools are offered without
 * executors, so the SDK returns the model's tool calls without running
 * anything — execution is the loop's job.
 * @param {{ kind: string, id: string, model: string, baseURL: string, apiKey: string, timeoutMs: number }} config
 * @returns {import("../loop.js").LLMProvider}
 */
export function makeProvider(config) {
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
