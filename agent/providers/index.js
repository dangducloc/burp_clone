// LLM providers for the chatbot (M8) — the only place the Vercel AI SDK is
// imported, so SDK API drift stays contained here.
//
// Two provider kinds, both OpenAI-compatible endpoints via
// @ai-sdk/openai-compatible (the plan's "one cloud + one local" requirement):
//   - "nim":    NVIDIA NIM (build.nvidia.com) — S1's best model was
//               z-ai/glm-5.3-flash here
//   - "local":  any OpenAI-compatible local server (Ollama, LM Studio, …)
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
const DEFAULT_TIMEOUT_MS = 120000;

/**
 * @typedef {import("../loop.js").LLMProvider} LLMProvider
 */

/**
 * Reads provider configuration from the environment.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ kind: "nim" | "local", id: string, model: string, baseURL: string, apiKey: string, timeoutMs: number } | null}
 *   null when the selected provider is not usable (missing key / model)
 */
export function providerConfigFromEnv(env = process.env) {
	const kind = env.BC_LLM_PROVIDER === "local" ? "local" : "nim";
	const timeoutMs = Number(env.BC_LLM_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS;
	if (kind === "local") {
		const model = env.BC_LOCAL_MODEL;
		if (!model) return null;
		return {
			kind,
			id: "local",
			model,
			baseURL: env.BC_LOCAL_BASE_URL ?? LOCAL_DEFAULT_BASE_URL,
			apiKey: env.BC_LOCAL_API_KEY ?? "",
			timeoutMs,
		};
	}
	const apiKey = env.NVIDIA_API_KEY ?? env.NVDIA_NIM_API_KEY;
	if (!apiKey) return null;
	return {
		kind,
		id: "nim",
		model: env.BC_NIM_MODEL ?? NIM_DEFAULT_MODEL,
		baseURL: env.NIM_BASE_URL ?? env.BC_NIM_BASE_URL ?? NIM_DEFAULT_BASE_URL,
		apiKey,
		timeoutMs,
	};
}

/**
 * Builds a provider over an OpenAI-compatible endpoint. The provider exposes
 * single-step semantics (see {@link LLMProvider}); the multi-round behavior
 * lives in the loop. Tools are offered without executors, so the SDK returns
 * the model's tool calls without running anything — execution is the loop's
 * job.
 * @param {{ kind: string, id: string, model: string, baseURL: string, apiKey: string, timeoutMs: number }} config
 * @returns {LLMProvider}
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
					throw err instanceof Error ? err : new Error(String(err));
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
 * @returns {LLMProvider | null}
 */
export function makeProviderFromEnv(env = process.env) {
	const config = providerConfigFromEnv(env);
	return config === null ? null : makeProvider(config);
}
