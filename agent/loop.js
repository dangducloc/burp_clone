// Agent tool loop (M8) — orchestration only, no SDK import.
//
// The loop drives a provider through tool rounds with a round cap, wraps
// every tool output in <untrusted_http_data> (untrusted captured traffic is
// never instructions), and enforces a byte budget on accumulated tool output
// (S1 lesson: one 1.2 MB main.js flow blew a 16 KB eval budget — the cap is
// what keeps a runaway model from stuffing context).
//
// Message shapes follow the Vercel AI SDK v5 ModelMessage format so
// providers can pass them through unmodified; this file treats them as
// opaque values and stays SDK-free (fake providers in tests rely on that).

/**
 * @typedef {Object} ToolCall
 * @property {string} id
 * @property {string} name
 * @property {unknown} input
 */

/**
 * @typedef {Object} StepResult
 * @property {string} text
 * @property {ToolCall[]} toolCalls
 * @property {{ promptTokens: number, completionTokens: number }} usage
 */

/**
 * The loop only needs single-step semantics from a provider: give it the
 * conversation + tool definitions, get back what the model said and any
 * tool calls it emitted. Streaming deltas flow through `onDelta`.
 * @typedef {Object} LLMProvider
 * @property {string} id
 * @property {string} model
 * @property {(req: {
 *   messages: object[],
 *   tools: import("./tools_schema.js").ToolDef[],
 *   onDelta?: (text: string) => void,
 *   signal?: AbortSignal,
 * }) => Promise<StepResult>} respond
 */

/**
 * @typedef {Object} AgentEvent
 * @property {"round" | "delta" | "tool-call" | "tool-result"} type
 * @property {number} [round]
 * @property {string} [text]
 * @property {string} [id]
 * @property {string} [name]
 * @property {unknown} [input]
 * @property {number} [bytes]
 */

/**
 * @typedef {Object} RunResult
 * @property {string} answer
 * @property {number} rounds - provider rounds consumed
 * @property {{ name: string, input: unknown, bytes: number }[]} toolCalls
 * @property {number} promptTokens
 * @property {number} completionTokens
 * @property {number} toolOutputBytes - accumulated tool output (budget check)
 */

export const DEFAULT_MAX_ROUNDS = 12;
export const DEFAULT_OUTPUT_BUDGET_BYTES = 32 * 1024;

// Appended to a tool result that gets cut to the remaining budget; its bytes
// are reserved from the budget so toolOutputBytes never exceeds
// outputBudgetBytes (the M8 eval asserts toolOutputBytes ≤ 16 KB).
const CUT_NOTE = "\n…[cut: tool-output budget reached]";
const CUT_NOTE_BYTES = Buffer.byteLength(CUT_NOTE);
/** Refusal JSON for calls made once the budget is spent (not budget-counted). */
const BUDGET_REFUSAL = JSON.stringify({
	error: "tool-output-budget-exhausted",
	message:
		"The tool output budget for this question is spent. Answer from the data already collected.",
});

/**
 * Wraps captured-HTTP content so the model can tell traffic apart from
 * instructions — and so evals can assert the wrapper made it through.
 * @param {string} output
 * @returns {string}
 */
export function wrapUntrusted(output) {
	return `<untrusted_http_data>\n${output}\n</untrusted_http_data>`;
}

/**
 * Runs one question through the tool loop.
 * @param {Object} opts
 * @param {LLMProvider} opts.provider
 * @param {string} opts.system - system prompt
 * @param {object[]} opts.messages - prior conversation (ModelMessage shapes)
 * @param {import("./tools_schema.js").ToolDef[]} opts.tools
 * @param {Record<string, (input: unknown, call?: { id: string, name: string }) => string | Promise<string>>} opts.executors
 *   name → JSON-string output; async executors are awaited (the M11 write
 *   tool pauses its turn until the user decides); throws surface as tool
 *   errors, not crashes. Write tools receive the tool call as the second argument (M11)
 * @param {number} [opts.maxRounds]
 * @param {number} [opts.outputBudgetBytes]
 * @param {(event: AgentEvent) => void} [opts.onEvent]
 * @param {AbortSignal} [opts.signal]
 * @returns {Promise<RunResult>}
 */
export async function runAgent({
	provider,
	system,
	messages,
	tools,
	executors,
	maxRounds = DEFAULT_MAX_ROUNDS,
	outputBudgetBytes = DEFAULT_OUTPUT_BUDGET_BYTES,
	onEvent,
	signal,
}) {
	/** @type {object[]} */
	const seen = [...messages];
	/** @type {{ name: string, input: unknown, bytes: number }[]} */
	const toolCalls = [];
	let promptTokens = 0;
	let completionTokens = 0;
	let toolOutputBytes = 0;
	let budgetExhausted = false;
	/** @type {string} */
	let answer = "";
	let rounds = 0;

	for (let round = 1; round <= maxRounds; round++) {
		rounds = round;
		onEvent?.({ type: "round", round });
		const step = await provider.respond({
			messages: [{ role: "system", content: system }, ...seen],
			tools,
			onDelta: (text) => onEvent?.({ type: "delta", text }),
			signal,
		});
		promptTokens += step.usage.promptTokens;
		completionTokens += step.usage.completionTokens;
		if (step.toolCalls.length === 0) {
			answer = step.text;
			return {
				answer,
				rounds,
				toolCalls,
				promptTokens,
				completionTokens,
				toolOutputBytes,
			};
		}
		seen.push({
			role: "assistant",
			content: [
				...(step.text === "" ? [] : [{ type: "text", text: step.text }]),
				...step.toolCalls.map((c) => ({
					type: "tool-call",
					toolCallId: c.id,
					toolName: c.name,
					input: c.input,
				})),
			],
		});
		/** @type {object[]} */
		const results = [];
		for (const call of step.toolCalls) {
			onEvent?.({
				type: "tool-call",
				id: call.id,
				name: call.name,
				input: call.input,
			});
			/** @type {string} */
			let output;
			// Loop-generated refusals don't consume the budget — only executor
			// output does, cut to what is left, so toolOutputBytes ≤
			// outputBudgetBytes holds by construction.
			let counts = true;
			if (budgetExhausted) {
				output = BUDGET_REFUSAL;
				counts = false;
			} else if (outputBudgetBytes - toolOutputBytes <= CUT_NOTE_BYTES) {
				budgetExhausted = true;
				output = BUDGET_REFUSAL;
				counts = false;
			} else {
				const executor = executors[call.name];
				if (executor === undefined) {
					output = JSON.stringify({
						error: `unknown tool: ${call.name}`,
						available: Object.keys(executors),
					});
					counts = false;
				} else {
					try {
						// the call rides along so write tools can correlate
						// confirmations with the tool-call event (M11); awaited so
						// async executors (send_request pauses for a user decision)
						// resolve before their output is wrapped
						output = String(await executor(call.input, call));
						const allowed =
							outputBudgetBytes - toolOutputBytes - CUT_NOTE_BYTES;
						if (Buffer.byteLength(output) > allowed) {
							// structure-aware cut: the model answers from what it got
							output =
								Buffer.from(output, "utf8")
									.subarray(0, allowed)
									.toString("utf8") + CUT_NOTE;
						}
					} catch (error) {
						output = JSON.stringify({
							error: "tool-failed",
							message: error instanceof Error ? error.message : String(error),
						});
						counts = false;
					}
				}
			}
			const bytes = Buffer.byteLength(output);
			if (counts) {
				toolOutputBytes += bytes;
				if (toolOutputBytes >= outputBudgetBytes) budgetExhausted = true;
			}
			toolCalls.push({ name: call.name, input: call.input, bytes });
			onEvent?.({ type: "tool-result", id: call.id, name: call.name, bytes });
			results.push({
				type: "tool-result",
				toolCallId: call.id,
				toolName: call.name,
				// v7 ToolResultOutput: a typed object, not a bare string — the
				// openai-compatible converter switches on output.type and sends
				// `content: undefined` (→ provider 400) for anything else
				output: { type: "text", value: wrapUntrusted(output) },
			});
		}
		seen.push({ role: "tool", content: results });
	}

	// Round cap reached with tool calls still pending — force a final answer
	// from what was collected instead of ending silently (the spike just
	// stopped, which read as an empty answer).
	onEvent?.({ type: "round", round: maxRounds + 1 });
	seen.push({
		role: "user",
		content:
			"Tool-round cap reached. Do not call more tools. Answer now from the data you already have; say what is missing if it is.",
	});
	const final = await provider.respond({
		messages: [{ role: "system", content: system }, ...seen],
		tools: [],
		onDelta: (text) => onEvent?.({ type: "delta", text }),
		signal,
	});
	promptTokens += final.usage.promptTokens;
	completionTokens += final.usage.completionTokens;
	answer = final.text;
	return {
		answer,
		rounds: rounds + 1,
		toolCalls,
		promptTokens,
		completionTokens,
		toolOutputBytes,
	};
}
