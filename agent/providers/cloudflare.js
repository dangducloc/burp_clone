// Cloudflare Workers AI provider + its endpoint fixes (extracted from
// providers/index.js so the barrel stays under the 400-line rule): the
// wire-message converter, harmony salvage, and the empty-final retry below.
//
// Workers AI's /ai/v1 endpoint REJECTS the AI SDK's array-part message
// contents (400 "'array' not in 'string'", found by the M8 eval), so it gets a
// plain fetch client that converts to plain-string messages itself, like the
// S1 spike did (spikes/s1_chatbot_har/provider.mjs, deleted 2026-11-12). The
// same endpoint fails to parse gpt-oss "harmony" channel output, which
// `salvageHarmony` recovers. `enrichProviderError` is shared with the SDK
// providers — re-exported from ./index.js.
import { z } from "zod";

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
 * harmony markers is returned untouched unless it IS the leak (a bare
 * "to=functions NAME" line with no arguments at all — 2026-11-21 retest),
 * and leaked tool calls are only salvaged when the endpoint surfaced none
 * (avoids double execution).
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
	// Bare leaked call with no arguments and no call marker (2026-11-21
	// retest: "commentary to=functions.search_history json" as the WHOLE
	// content): `{}` is the faithful reading — no arguments were emitted. If
	// the tool requires them, the loop surfaces a tool error and the model
	// retries properly; ending the run with this text as the "answer" would
	// be guaranteed wrong.
	if (salvaged.length === 0 && !hasToolCalls) {
		const bare =
			/^(?:assistant|commentary)?\s*to=functions[.\s]+([A-Za-z0-9_]+)(?:\s+json)?\s*$/.exec(
				text,
			);
		if (bare) {
			salvaged.push({
				id: `salvaged-${salvaged.length + 1}`,
				name: bare[1],
				input: {},
			});
			text = "";
		}
	}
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
export function makeCloudflareProvider(config) {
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
			/** One HTTP round: call the endpoint, parse, salvage, classify. */
			const attempt = async () => {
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
				return {
					text: finalText,
					toolCalls: finalCalls,
					usage: {
						promptTokens: Number(json.usage?.prompt_tokens ?? 0),
						completionTokens: Number(json.usage?.completion_tokens ?? 0),
					},
				};
			};
			let step = await attempt();
			if (step.toolCalls.length === 0 && step.text === "") {
				// M8 eval retest (2026-11-21): the endpoint sometimes answers 200
				// with an EMPTY final channel — no content and no harmony markers,
				// so salvageHarmony has nothing to recover. One clean retry; if it
				// is still empty, fail loudly instead of handing the loop a
				// meaningless terminal step. A pure tool-call round with empty
				// text is normal and never retried.
				const first = step;
				step = await attempt();
				step.usage = {
					promptTokens: first.usage.promptTokens + step.usage.promptTokens,
					completionTokens:
						first.usage.completionTokens + step.usage.completionTokens,
				};
				if (step.toolCalls.length === 0 && step.text === "") {
					throw new Error(
						`cloudflare empty final answer from ${config.model} on two consecutive attempts`,
					);
				}
			}
			if (step.text !== "") onDelta?.(step.text);
			return step;
		},
	};
}
