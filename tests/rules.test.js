import { describe, expect, it } from "vitest";
import { InterceptQueue } from "../engine/pipeline/intercept.js";
import {
	applyRules,
	hasResponseRules,
	isValidRuleRegex,
} from "../engine/pipeline/rules.js";
import {
	addRule,
	listRules,
	openDb,
	setRuleEnabled,
} from "../engine/store/repo.js";

/**
 * @param {import("../engine/pipeline/rules.js").MrrRule["target"]} target
 * @param {string} regex
 * @param {string} replacement
 * @param {{ enabled?: boolean }} [opts]
 * @returns {import("../engine/pipeline/rules.js").MrrRule}
 */
function rule(target, regex, replacement, opts = {}) {
	return {
		target,
		regex,
		replacement,
		order_index: 1,
		enabled:
			opts.enabled === false ? /** @type {0} */ (0) : /** @type {1} */ (1),
	};
}

const REQ = Buffer.from(
	"GET /x HTTP/1.1\r\nHost: lab.local\r\nUser-Agent: bc-test\r\n\r\n",
	"latin1",
);

const RES = Buffer.from(
	"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 5\r\n\r\nhello",
	"latin1",
);

describe("rules engine (RE2)", () => {
	it("replaces matches and preserves everything else byte-exactly", () => {
		const out = applyRules(
			[rule("request", "bc-test", "bc-pro")],
			"request",
			REQ,
		);
		expect(out.toString("latin1")).toContain("User-Agent: bc-pro");
		expect(out.toString("latin1")).toContain("Host: lab.local");
	});

	it("keeps the CRLF framing when a rule swallows the CR of a terminator", () => {
		// RE2's "." matches the CR too, so "User-Agent: .*" used to eat it and
		// leave a bare LF — strict servers answer 400 to such a request
		const out = applyRules(
			[rule("header", "User-Agent: .*", "User-Agent: burpclone-lab")],
			"request",
			REQ,
		);
		const text = out.toString("latin1");
		expect(text).toContain("User-Agent: burpclone-lab\r\n");
		expect(text).toContain("\r\n\r\n");
		expect(text).not.toMatch(/[^\r]\n/);
	});

	it("keeps the CRLF framing for whole-request rules too", () => {
		const out = applyRules(
			[rule("request", "Host: .*", "Host: lab.local")],
			"request",
			REQ,
		);
		const text = out.toString("latin1");
		expect(text).toContain("Host: lab.local\r\n");
		expect(text).not.toMatch(/[^\r]\n/);
	});

	it("leaves LF-only messages alone", () => {
		const lfReq = Buffer.from(
			"GET /x HTTP/1.1\nHost: lab.local\nUser-Agent: bc-test\n\n",
			"latin1",
		);
		const out = applyRules(
			[rule("header", "User-Agent: .*", "User-Agent: other")],
			"request",
			lfReq,
		);
		expect(out.toString("latin1")).toContain("User-Agent: other\n");
		expect(out.toString("latin1")).not.toContain("\r\n");
	});

	it("applies rules in order_index order", () => {
		const rules = [
			{ ...rule("request", "ZZTEST", "AAFINAL"), order_index: 2 },
			{ ...rule("request", "bc-test", "ZZTEST"), order_index: 1 },
		];
		const out = applyRules(rules, "request", REQ);
		// order 1: bc-test -> ZZTEST, order 2: ZZTEST -> AAFINAL
		expect(out.toString("latin1")).toContain("User-Agent: AAFINAL");
	});

	it("skips disabled rules and non-matching sides", () => {
		const out = applyRules(
			[rule("response", "bc-test", "NOPE", { enabled: false })],
			"request",
			REQ,
		);
		expect(out.equals(REQ)).toBe(true);
	});

	it("header rules touch only the head, body rules only the body", () => {
		const body = Buffer.from(
			"POST /x HTTP/1.1\r\nHost: lab.local\r\nContent-Length: 5\r\n\r\nhello",
			"latin1",
		);
		const headerOut = applyRules(
			[rule("header", "lab\\.local", "haxed")],
			"request",
			body,
		);
		expect(headerOut.toString("latin1")).toContain("Host: haxed");
		expect(headerOut.toString("latin1")).toContain("\r\n\r\nhello");

		const bodyOut = applyRules(
			[rule("body", "hello", "HELLO")],
			"request",
			body,
		);
		expect(bodyOut.toString("latin1")).toContain("\r\n\r\nHELLO");
		// Content-Length got recalculated because the body length changed
		expect(bodyOut.toString("latin1")).toContain("Content-Length: 5");
		expect(bodyOut.subarray(bodyOut.indexOf("\r\n\r\n") + 4).length).toBe(5);
	});

	it("recalculates Content-Length when the body length changes", () => {
		const out = applyRules(
			[rule("body", "hello", "hello world")],
			"response",
			RES,
		);
		const text = out.toString("latin1");
		expect(text).toContain("Content-Length: 11");
		expect(text.endsWith("hello world")).toBe(true);
	});

	it("ReDoS patterns finish instantly (RE2, ADR-11)", () => {
		const evil = rule("request", "(a+)+$", "x");
		const buf = Buffer.from(
			`GET /${"a".repeat(40)}! HTTP/1.1\r\nHost: lab.local\r\n\r\n`,
			"latin1",
		);
		const t0 = Date.now();
		const out = applyRules([evil], "request", buf);
		expect(Date.now() - t0).toBeLessThan(1000);
		void out;
	});

	it("skips buffers over the size cap", () => {
		const big = Buffer.concat([RES, Buffer.alloc(2_000_000, 0x61)]);
		const out = applyRules([rule("response", "hello", "bye")], "response", big);
		expect(out.equals(big)).toBe(true);
	});

	it("hasResponseRules only counts enabled response-side rules", () => {
		expect(hasResponseRules([rule("request", "a", "b")])).toBe(false);
		expect(hasResponseRules([rule("body", "a", "b")])).toBe(true);
		expect(
			hasResponseRules([rule("response", "a", "b", { enabled: false })]),
		).toBe(false);
	});

	it("isValidRuleRegex accepts RE2 patterns and rejects the rest", () => {
		expect(isValidRuleRegex(".*")).toBe(true);
		expect(isValidRuleRegex("(a+)+$")).toBe(true);
		expect(isValidRuleRegex("(?!x)")).toBe(false); // RE2 has no lookahead
		expect(isValidRuleRegex("a(b")).toBe(false);
	});

	it("rules from the db flow through the engine", () => {
		const db = openDb(":memory:");
		const id = addRule(db, {
			target: "request",
			regex: "bc-test",
			replacement: "from-db",
		});
		const rules =
			/** @type {import("../engine/pipeline/rules.js").MrrRule[]} */ (
				listRules(db)
			);
		const out = applyRules(rules, "request", REQ);
		expect(out.toString("latin1")).toContain("User-Agent: from-db");
		setRuleEnabled(db, id, false);
		const offRules =
			/** @type {import("../engine/pipeline/rules.js").MrrRule[]} */ (
				listRules(db)
			);
		expect(applyRules(offRules, "request", REQ).equals(REQ)).toBe(true);
	});
});

describe("InterceptQueue", () => {
	it("holds until forward, returning the (possibly edited) bytes", async () => {
		const q = new InterceptQueue();
		const raw = Buffer.from("abc", "latin1");
		const item = q.hold("request", { host: "h" }, raw);
		expect(q.size).toBe(1);
		expect(q.list()[0]?.kind).toBe("request");
		setTimeout(() => {
			q.forward(item.id, Buffer.from("edited", "latin1"));
		}, 10);
		const outcome = await item.settled;
		expect(outcome.action).toBe("forward");
		expect(outcome.raw.toString()).toBe("edited");
		expect(q.size).toBe(0);
	});

	it("drop resolves with action=drop", async () => {
		const q = new InterceptQueue();
		const item = q.hold("response", {}, Buffer.alloc(0));
		setTimeout(() => q.drop(item.id), 10);
		const outcome = await item.settled;
		expect(outcome.action).toBe("drop");
	});

	it("auto-forwards the original bytes after the timeout", async () => {
		const q = new InterceptQueue({ timeoutMs: 30 });
		const item = q.hold("request", {}, Buffer.from("orig", "latin1"));
		const outcome = await item.settled;
		expect(outcome.action).toBe("forward");
		expect(outcome.raw.toString()).toBe("orig");
	});

	it("disabling the queue releases everything held", async () => {
		const q = new InterceptQueue();
		const a = q.hold("request", {}, Buffer.from("a", "latin1"));
		const b = q.hold("response", {}, Buffer.from("b", "latin1"));
		q.setEnabled(false);
		const outcomes = await Promise.all([a.settled, b.settled]);
		expect(outcomes.every((o) => o.action === "forward")).toBe(true);
		expect(q.size).toBe(0);
	});
});
