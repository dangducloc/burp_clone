import { describe, expect, it } from "vitest";
import { salvageHarmony } from "../agent/providers/index.js";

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
});
