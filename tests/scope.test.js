import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { isValidRegex, matchScope } from "../engine/pipeline/scope.js";
import { startProxyListener } from "../engine/proxy/listener.js";
import {
	addScopeRule,
	listFlows,
	listScopeRules,
	openDb,
} from "../engine/store/repo.js";

/**
 * @param {"include" | "exclude"} kind
 * @param {string} host_regex
 * @param {string | null} [path_regex]
 * @param {boolean} [enabled]
 * @returns {import("../engine/pipeline/scope.js").ScopeRuleLike}
 */
function rule(kind, host_regex, path_regex = null, enabled = true) {
	return { kind, host_regex, path_regex, enabled: enabled ? 1 : 0 };
}

describe("matchScope", () => {
	it("empty rules = nothing in scope (ADR-9)", () => {
		expect(matchScope([], "lab.local")).toBe(false);
	});

	it("a matching include puts the target in scope", () => {
		const rules = [rule("include", ".*\\.lab\\.local")];
		expect(matchScope(rules, "app.lab.local")).toBe(true);
		expect(matchScope(rules, "evil.com")).toBe(false);
	});

	it("exclude overrides include", () => {
		const rules = [
			rule("include", ".*\\.lab\\.local"),
			rule("exclude", "^ads\\."),
		];
		expect(matchScope(rules, "app.lab.local")).toBe(true);
		expect(matchScope(rules, "ads.lab.local")).toBe(false);
	});

	it("disabled rules are skipped", () => {
		const rules = [rule("include", ".*", null, false)];
		expect(matchScope(rules, "anything.com")).toBe(false);
	});

	it("path_regex narrows the match", () => {
		const rules = [rule("include", "lab\\.local", "^/api/")];
		expect(matchScope(rules, "lab.local", "/api/users")).toBe(true);
		expect(matchScope(rules, "lab.local", "/static/logo.png")).toBe(false);
	});

	it("invalid patterns are ignored instead of throwing", () => {
		const rules = [rule("include", "*.com"), rule("include", "good\\.com")];
		expect(matchScope(rules, "good.com")).toBe(true);
		expect(matchScope(rules, "bad.com")).toBe(false);
	});

	it("matching is case-insensitive on hosts", () => {
		const rules = [rule("include", "^LAB\\.")];
		expect(matchScope(rules, "lab.local")).toBe(true);
	});
});

describe("isValidRegex", () => {
	it("accepts real patterns and rejects broken ones", () => {
		expect(isValidRegex(".*\\.lab\\.local")).toBe(true);
		expect(isValidRegex("^/api/")).toBe(true);
		expect(isValidRegex("*.com")).toBe(false);
		expect(isValidRegex("a(b")).toBe(false);
	});
});

describe("capture-time scope flagging", () => {
	/** @type {Array<() => Promise<void>>} */
	const cleanups = [];
	afterEach(async () => {
		for (const c of cleanups.reverse()) await c();
		cleanups.length = 0;
	});

	it("flows to an in-scope host are flagged in_scope=1", async () => {
		const db = openDb(":memory:");
		addScopeRule(db, { kind: "include", hostRegex: "^127\\.0\\.0\\.1$" });

		const origin = net.createServer((sock) => {
			sock.on("data", (d) => {
				sock.write(
					Buffer.from(
						"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nhi",
						"latin1",
					),
				);
				void d;
			});
		});
		await new Promise((resolve) =>
			origin.listen(0, "127.0.0.1", () => resolve(undefined)),
		);
		const originPort = /** @type {import("node:net").AddressInfo} */ (
			origin.address()
		).port;
		cleanups.push(
			() => new Promise((resolve) => origin.close(() => resolve(undefined))),
		);

		const proxy = await startProxyListener({ port: 0, db });
		cleanups.push(proxy.close);

		const client = net.connect(proxy.port, "127.0.0.1");
		cleanups.push(
			() =>
				new Promise((resolve) => {
					client.destroy();
					resolve(undefined);
				}),
		);
		/** @type {Buffer[]} */
		const parts = [];
		client.on("data", (d) => parts.push(/** @type {Buffer} */ (d)));
		client.write(
			Buffer.from(
				`GET http://127.0.0.1:${originPort}/x HTTP/1.1\r\nHost: 127.0.0.1:${originPort}\r\n\r\n`,
				"latin1",
			),
		);

		await new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error("timeout")), 3000);
			client.on("data", function onData(c) {
				if (
					Buffer.concat([...parts, /** @type {Buffer} */ (c)]).includes(
						Buffer.from("hi"),
					)
				) {
					clearTimeout(timer);
					resolve(undefined);
				}
			});
		});

		// flows land via the batched writer — wait for the flush
		const start = Date.now();
		while (listFlows(db).length === 0) {
			if (Date.now() - start > 3000) throw new Error("flow never flushed");
			await new Promise((r) => setTimeout(r, 20));
		}

		const flows = listFlows(db);
		expect(flows).toHaveLength(1);
		expect(flows[0]?.host).toBe("127.0.0.1");
		expect(flows[0]?.in_scope).toBe(1);
		expect(listScopeRules(db)).toHaveLength(1);
	});
});
