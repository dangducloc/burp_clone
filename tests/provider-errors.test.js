import { describe, expect, it } from "vitest";
import { enrichProviderError } from "../agent/providers/index.js";

// The helper lived in the removed cloudflare provider (ADR-21) and moved to
// the providers barrel — the SDK providers' error path depends on it.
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
