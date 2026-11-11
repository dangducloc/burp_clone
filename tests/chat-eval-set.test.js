import { describe, expect, it } from "vitest";
import {
	failedPatterns,
	missingTools,
	normalizeAnswer,
	ORIGINAL_SET_COUNT,
	QUESTIONS,
} from "../agent/evals/index.js";

describe("M8 eval set (regression baseline, ADR-S1)", () => {
	it("keeps the full 50-question set with the original 15 first", () => {
		expect(QUESTIONS).toHaveLength(50);
		// the M8 gate measures the first ORIGINAL_SET_COUNT questions — the
		// order is part of the contract with the runner's --set flag
		const original = QUESTIONS.slice(0, ORIGINAL_SET_COUNT);
		expect(original.every((q) => !q.q.includes("testfire"))).toBe(true);
		const expanded = QUESTIONS.slice(ORIGINAL_SET_COUNT);
		expect(
			expanded.filter((q) => q.q.includes("testfire") || q.q.includes("Altoro"))
				.length,
		).toBeGreaterThanOrEqual(5);
		// spot-check the Altoro ground truth made it over intact
		expect(expanded.some((q) => q.mustMatch.includes("/bank/main\\.jsp"))).toBe(
			true,
		);
	});

	it("every question is well-formed and its patterns compile", () => {
		const texts = new Set();
		for (const item of QUESTIONS) {
			expect(item.q.length).toBeGreaterThan(10);
			expect(texts.has(item.q)).toBe(false);
			texts.add(item.q);
			expect(item.tools.length).toBeGreaterThan(0);
			for (const entry of item.tools) {
				const group = Array.isArray(entry) ? entry : [entry];
				expect(group.length).toBeGreaterThan(0);
				for (const tool of group) {
					expect([
						"search_history",
						"get_response",
						"get_sitemap",
						"diff_responses",
					]).toContain(tool);
				}
			}
			expect(item.mustMatch.length).toBeGreaterThan(0);
			for (const pattern of item.mustMatch) {
				expect(
					() => new RegExp(pattern.replace(/^\(\?i\)/, ""), "i"),
				).not.toThrow();
			}
		}
	});

	it("missingTools treats a string as required and a group as any-of", () => {
		const called = ["search_history", "diff_responses"];
		expect(missingTools(["search_history"], called)).toEqual([]);
		expect(missingTools(["get_response"], called)).toEqual(["get_response"]);
		expect(missingTools([["get_response", "diff_responses"]], called)).toEqual(
			[],
		);
		expect(missingTools([["get_sitemap", "get_response"]], called)).toEqual([
			"get_sitemap|get_response",
		]);
		// mixed: one satisfied string, one unmet group
		expect(
			missingTools(["search_history", ["get_sitemap", "get_response"]], called),
		).toEqual(["get_sitemap|get_response"]);
	});

	it("normalizes unicode lookalikes before matching (S1 lesson 3)", () => {
		// U+2011 non-breaking hyphen in the address, thin space in the product
		const wobbly =
			"admin@juice\u2011sh.op drank Apple\u2009Juice at 1\u00a0.99";
		expect(normalizeAnswer(wobbly)).toBe(
			"admin@juice-sh.op drank Apple Juice at 1 .99",
		);
		expect(failedPatterns(["admin@juice-sh\\.op"], wobbly)).toEqual([]);
	});

	it("failedPatterns is case-insensitive and reports misses precisely", () => {
		const answer = "The response was 401 Unauthorized.";
		expect(failedPatterns(["(?i)unauthorized"], answer)).toEqual([]);
		expect(failedPatterns(["401", "200"], answer)).toEqual(["200"]);
		// an invalid pattern counts as a failure, never a crash
		expect(failedPatterns(["([bad"], answer)).toEqual(["([bad"]);
	});
});
