import { describe, expect, it } from "vitest";
import { DEFAULT_MAX_ROUNDS, runAgent } from "../agent/loop.js";

/**
 * Builds a scripted provider: one step per `respond` call (the last step
 * repeats when the script runs out). Records the message lists it was
 * given so tests can assert on the conversation shape.
 * @param {Array<{
 *   text?: string,
 *   deltas?: string[],
 *   toolCalls?: Array<{ id: string, name: string, input: unknown }>,
 * }>} steps
 */
function fakeProvider(steps) {
	let i = 0;
	/** @type {object[][]} */
	const requests = [];
	return {
		id: "fake",
		model: "fake-model",
		requests,
		/** @param {any} req @returns {Promise<any>} */
		async respond({ messages, onDelta }) {
			requests.push(messages);
			const step = steps[Math.min(i, steps.length - 1)];
			i++;
			for (const d of step.deltas ?? []) onDelta?.(d);
			return {
				text: step.text ?? "",
				toolCalls: step.toolCalls ?? [],
				usage: { promptTokens: 10, completionTokens: 5 },
			};
		},
	};
}

const TOOLS = [
	{
		name: "echo",
		description: "echoes its input",
		parameters: {
			/** fake — never parsed in loop tests */
		},
	},
];

describe("runAgent", () => {
	it("runs a tool round and then answers", async () => {
		const provider = fakeProvider([
			{ toolCalls: [{ id: "c1", name: "echo", input: { v: 1 } }] },
			{ text: "done", deltas: ["do", "ne"] },
		]);
		/** @type {any[]} */
		const events = [];
		const result = await runAgent({
			provider,
			system: "sys",
			messages: [{ role: "user", content: "q" }],
			tools: /** @type {any} */ (TOOLS),
			executors: {
				echo: (input) => JSON.stringify({ echoed: input }),
			},
			onEvent: (e) => events.push(e),
		});
		expect(result.answer).toBe("done");
		expect(result.rounds).toBe(2);
		expect(result.toolCalls).toHaveLength(1);
		expect(result.toolCalls[0].bytes).toBeGreaterThan(0);
		expect(result.promptTokens).toBe(20);
		expect(result.completionTokens).toBe(10);
		expect(result.toolOutputBytes).toBeGreaterThan(0);
		const types = events.map((e) => e.type);
		expect(types).toContain("round");
		expect(types).toContain("delta");
		expect(types).toContain("tool-call");
		expect(types).toContain("tool-result");
		// the tool output reached the provider wrapped in the untrusted tag
		const toolMessage = provider.requests[1].find(
			(/** @type {any} */ m) => m.role === "tool",
		);
		expect(toolMessage.content[0].output).toEqual({
			type: "text",
			value: expect.stringContaining("<untrusted_http_data>"),
		});
		expect(toolMessage.content[0].output.value).toContain("echoed");
	});

	it("reports unknown tools as tool errors and keeps going", async () => {
		const provider = fakeProvider([
			{ toolCalls: [{ id: "c1", name: "nope", input: {} }] },
			{ text: "recovered" },
		]);
		const result = await runAgent({
			provider,
			system: "sys",
			messages: [{ role: "user", content: "q" }],
			tools: [],
			executors: { echo: () => "{}" },
		});
		const toolMessage = provider.requests[1].find(
			(/** @type {any} */ m) => m.role === "tool",
		);
		expect(
			JSON.parse(toolMessage.content[0].output.value),
		).toMatchObject({
			error: "unknown tool: nope",
		});
		expect(result.answer).toBe("recovered");
	});

	it("turns executor failures into tool errors instead of crashing", async () => {
		const provider = fakeProvider([
			{ toolCalls: [{ id: "c1", name: "echo", input: {} }] },
			{ text: "recovered" },
		]);
		const result = await runAgent({
			provider,
			system: "sys",
			messages: [{ role: "user", content: "q" }],
			tools: [],
			executors: {
				echo: () => {
					throw new Error("boom");
				},
			},
		});
		const toolMessage = provider.requests[1].find(
			(/** @type {any} */ m) => m.role === "tool",
		);
		expect(
			JSON.parse(toolMessage.content[0].output.value),
		).toMatchObject({
			error: "tool-failed",
			message: "boom",
		});
		expect(result.answer).toBe("recovered");
	});

	it("forces a final answer when the round cap hits", async () => {
		const provider = fakeProvider([
			{ toolCalls: [{ id: "c1", name: "echo", input: 1 }] },
		]);
		const result = await runAgent({
			provider,
			system: "sys",
			messages: [{ role: "user", content: "q" }],
			tools: /** @type {any} */ (TOOLS),
			executors: { echo: () => "{}" },
			maxRounds: 2,
		});
		// 2 tool rounds + the forced final answer
		expect(result.rounds).toBe(3);
		expect(result.answer).toBe("");
		expect(result.toolCalls).toHaveLength(2);
		// the forced call carries no tools and tells the model to answer now
		const lastRequest = provider.requests[provider.requests.length - 1];
		const lastMessage = lastRequest[lastRequest.length - 1];
		expect(lastMessage.role).toBe("user");
		expect(lastMessage.content).toContain("Tool-round cap reached");
	});

	it("cuts tool output once the byte budget is spent", async () => {
		const provider = fakeProvider([
			{ toolCalls: [{ id: "c1", name: "echo", input: 1 }] },
			{ toolCalls: [{ id: "c2", name: "echo", input: 2 }] },
			{ text: "gave up gracefully" },
		]);
		const result = await runAgent({
			provider,
			system: "sys",
			messages: [{ role: "user", content: "q" }],
			tools: /** @type {any} */ (TOOLS),
			executors: { echo: () => JSON.stringify({ pad: "x".repeat(1000) }) },
			outputBudgetBytes: 10,
		});
		const secondToolMessage = provider.requests[2].find(
			(/** @type {any} */ m) => m.role === "tool",
		);
		expect(
			JSON.parse(secondToolMessage.content[1].output.value),
		).toMatchObject({
			error: "tool-output-budget-exhausted",
		});
		expect(result.answer).toBe("gave up gracefully");
	});

	it("defaults to the documented round cap", () => {
		expect(DEFAULT_MAX_ROUNDS).toBe(12);
	});
});
