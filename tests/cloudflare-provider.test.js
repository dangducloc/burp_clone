import { afterEach, describe, expect, it, vi } from "vitest";
import {
	enrichProviderError,
	makeCloudflareProvider,
	salvageHarmony,
} from "../agent/providers/index.js";

describe("enrichProviderError (404 actionability)", () => {
	const config = { id: "nim", model: "moonshotai/kimi-k2.6" };

	it("rewrites 404s into an actionable message with the model name", () => {
		const err = Object.assign(new Error("Not Found"), { statusCode: 404 });
		const out = enrichProviderError(err, config);
		expect(out.message).toContain("moonshotai/kimi-k2.6");
		expect(out.message).toContain("404");
		expect(out.message).toContain("enable it");
	});

	it("reads statusCode or status", () => {
		const viaStatus = Object.assign(new Error("Not Found"), { status: 404 });
		expect(enrichProviderError(viaStatus, config).message).toContain(
			"not available",
		);
	});

	it("passes other errors through untouched", () => {
		const timeout = Object.assign(new Error("aborted due to timeout"), {
			statusCode: 504,
		});
		expect(enrichProviderError(timeout, config).message).toBe(
			"aborted due to timeout",
		);
		expect(enrichProviderError(new Error("boom"), config).message).toBe("boom");
		expect(enrichProviderError("raw string", config).message).toBe(
			"raw string",
		);
	});
});

// Samples are REAL leaked outputs from the M8 eval run (gpt-oss-120b on
// Cloudflare Workers AI, 2026-11-11) — the endpoint fails to parse the
// model's harmony channel format, so the provider must salvage it.
describe("salvageHarmony (cloudflare gpt-oss)", () => {
	it("returns clean content untouched", () => {
		const clean = "The wallet balance is **0**.";
		expect(salvageHarmony(clean, false)).toEqual({
			text: clean,
			toolCalls: [],
		});
	});

	it("extracts the final answer after the last start marker", () => {
		const leaked =
			"analysis: we need the wallet balance. flow 12.<|end|><|start|>assistant<|channel|>final<|message|>The balance is **0**.<|end|>";
		expect(salvageHarmony(leaked, false).text).toBe("The balance is **0**.");
	});

	it("falls back to text after the last end marker (mangled analysis)", () => {
		// real sample: analysis<|end|>We need list POST requests …
		const leaked =
			"analysis<|end|>We need list POST requests. POST entries: /doLogin; /rest/user/login";
		expect(salvageHarmony(leaked, false).text).toBe(
			"We need list POST requests. POST entries: /doLogin; /rest/user/login",
		);
	});

	it("keeps content alone when no markers exist at all", () => {
		expect(salvageHarmony("plain answer", false).text).toBe("plain answer");
	});

	it("salvages a leaked tool call only when the endpoint surfaced none", () => {
		const leaked =
			'to=functions.get_response commentary json {"flow_id": 13}<|call|>';
		const out = salvageHarmony(leaked, false);
		expect(out.toolCalls).toEqual([
			{ id: "salvaged-1", name: "get_response", input: { flow_id: 13 } },
		]);
		expect(out.text).toBe("");
		// endpoint already returned structured calls — leave the text alone
		const kept = salvageHarmony(leaked, true);
		expect(kept.toolCalls).toEqual([]);
		expect(kept.text).toContain("to=functions");
	});

	it("keeps malformed leaked calls as text instead of guessing", () => {
		const leaked =
			"to=functions diff_responses commentary json {broken<|call|>";
		const out = salvageHarmony(leaked, false);
		expect(out.toolCalls).toEqual([]);
		expect(out.text).toContain("diff_responses");
	});

	it("recovers a bare leaked call with no arguments and no call marker", () => {
		// real sample from the 2026-11-21 retest run — the whole content is
		// the leak: no JSON body, no <|call|> marker
		const leaked = "commentary to=functions.search_history json";
		const out = salvageHarmony(leaked, false);
		expect(out.toolCalls).toEqual([
			{ id: "salvaged-1", name: "search_history", input: {} },
		]);
		expect(out.text).toBe("");
	});
});

// The endpoint sometimes answers 200 with an EMPTY final channel (M8 eval
// retest, 2026-11-21): no content, no harmony markers — nothing to salvage.
// The provider retries the round once and only fails after a second empty
// final; a pure tool-call round with empty text is normal and never retried.
describe("empty final answer retry (cloudflare gpt-oss)", () => {
	const config = {
		id: "cloudflare",
		model: "@cf/openai/gpt-oss-120b",
		baseURL: "https://example.test/ai/v1",
		apiKey: "k",
		timeoutMs: 1_000,
	};

	/** @param {any[]} payloads 200 JSON bodies, one per HTTP call */
	function fakeEndpoint(payloads) {
		const calls = vi.fn();
		let n = 0;
		vi.stubGlobal(
			"fetch",
			vi.fn(() => {
				calls();
				const payload = payloads[Math.min(n++, payloads.length - 1)];
				return Promise.resolve(new Response(JSON.stringify(payload)));
			}),
		);
		return calls;
	}

	const respond = () =>
		makeCloudflareProvider(config).respond({
			messages: [{ role: "user", content: "q" }],
			tools: [],
		});

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("retries once when the final answer comes back empty, then succeeds", async () => {
		const calls = fakeEndpoint([
			{ choices: [{ message: { content: "", role: "assistant" } }] },
			{ choices: [{ message: { content: "The balance is 0." } }] },
		]);
		const out = await respond();
		expect(calls).toHaveBeenCalledTimes(2);
		expect(out.text).toBe("The balance is 0.");
		expect(out.toolCalls).toEqual([]);
	});

	it("throws after two consecutive empty finals instead of ending the loop silently", async () => {
		const calls = fakeEndpoint([
			{ choices: [{ message: { content: "" } }] },
			{ choices: [{ message: { content: "" } }] },
		]);
		await expect(respond()).rejects.toThrow(/empty final answer/);
		expect(calls).toHaveBeenCalledTimes(2);
	});

	it("sums usage across both attempts", async () => {
		fakeEndpoint([
			{
				choices: [{ message: { content: "" } }],
				usage: { prompt_tokens: 10, completion_tokens: 5 },
			},
			{
				choices: [{ message: { content: "ok" } }],
				usage: { prompt_tokens: 10, completion_tokens: 7 },
			},
		]);
		const out = await respond();
		expect(out.usage).toEqual({ promptTokens: 20, completionTokens: 12 });
	});

	it("never retries a normal tool-call round with empty text", async () => {
		const calls = fakeEndpoint([
			{
				choices: [
					{
						message: {
							content: "",
							tool_calls: [
								{
									id: "call-1",
									function: { name: "search_history", arguments: '{"q":"x"}' },
								},
							],
						},
					},
				],
			},
		]);
		const out = await respond();
		expect(calls).toHaveBeenCalledTimes(1);
		expect(out.toolCalls).toEqual([
			{ id: "call-1", name: "search_history", input: { q: "x" } },
		]);
	});
});
