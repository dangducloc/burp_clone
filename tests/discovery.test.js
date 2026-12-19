import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { discoverSpa } from "../engine/discovery/spa.js";
import { openDb } from "../engine/store/repo.js";

/** Minimal discovery session stand-in; it never clicks or submits forms. */
class FakeSpaSession {
	/** @param {any[]} [resources] @param {string[]} [links] */
	constructor(resources = [], links = []) {
		/** @type {((info: any) => Promise<"continue" | "fail">) | null} */
		this.handler = null;
		/** @type {any[]} */
		this.pendingResources = [...resources];
		this.links = links;
		/** @type {string[]} */
		this.navigated = [];
		this.closed = false;
	}

	/** @param {(info: any) => Promise<"continue" | "fail">} handler */
	onPausedRequest(handler) {
		this.handler = handler;
	}

	/** @param {string} url */
	async navigate(url) {
		this.navigated.push(url);
		const resources = this.pendingResources;
		this.pendingResources = [];
		for (const resource of resources) {
			await this.handler?.(resource);
		}
	}

	async waitForLoad() {}
	async collectLinks() {
		return this.links;
	}

	async close() {
		this.closed = true;
	}
}

/** @type {import("better-sqlite3").Database} */
let db = /** @type {any} */ (undefined);

beforeEach(() => {
	db = openDb(":memory:");
	db.prepare(
		"INSERT INTO scope_rule (kind, host_regex, enabled) VALUES ('include', '^app\\.local$', 1)",
	).run();
});

afterEach(() => {
	db?.close();
});

describe("SPA discovery service", () => {
	it("allows same-origin in-scope traffic and blocks out-of-scope requests", async () => {
		const session = new FakeSpaSession(
			[
				{
					requestId: "r1",
					url: "http://app.local/api/items",
					method: "GET",
					resourceType: "XHR",
					tabId: null,
					frameId: null,
				},
				{
					requestId: "r2",
					url: "http://evil.example/api",
					method: "GET",
					resourceType: "Fetch",
					tabId: null,
					frameId: null,
				},
			],
			["http://app.local/admin"],
		);
		const result = await discoverSpa(db, {
			targetUrl: "http://app.local/",
			maxPages: 2,
			maxRequests: 10,
			session,
		});
		expect(session.navigated).toEqual([
			"http://app.local/",
			"http://app.local/admin",
		]);
		expect(result.requests_allowed).toBe(1);
		expect(result.requests[0]).toMatchObject({
			url: "http://app.local/api/items",
			flow_id: null,
		});
		expect(result.requests_blocked).toBe(1);
		expect(result.blocked[0]).toMatchObject({
			url: "http://evil.example/api",
			reason: "out-of-scope",
		});
	});

	it("subscribes to the load event before starting navigation", async () => {
		const session = new FakeSpaSession();
		let waitingForLoad = false;
		session.waitForLoad = async () => {
			waitingForLoad = true;
		};
		session.navigate = async () => {
			if (!waitingForLoad) throw new Error("load event was missed");
		};

		const result = await discoverSpa(db, {
			targetUrl: "http://app.local/",
			maxPages: 1,
			session,
		});
		expect(result.pages).toEqual(["http://app.local/"]);
		expect(result.blocked).toEqual([]);
	});

	it("stops further requests when the request budget is exhausted", async () => {
		const session = new FakeSpaSession([
			{
				requestId: "r1",
				url: "http://app.local/api/one",
				method: "GET",
				resourceType: "XHR",
				tabId: null,
				frameId: null,
			},
			{
				requestId: "r2",
				url: "http://app.local/api/two",
				method: "GET",
				resourceType: "XHR",
				tabId: null,
				frameId: null,
			},
		]);
		const result = await discoverSpa(db, {
			targetUrl: "http://app.local/",
			maxPages: 1,
			maxRequests: 1,
			session,
		});
		expect(result.requests_allowed).toBe(1);
		expect(result.requests_blocked).toBe(1);
		expect(result.blocked[0]?.reason).toBe("request-budget");
		expect(result.cut).toBe(true);
		expect(result.cut_reason).toContain("send budget exhausted");
	});

	it("closes the dedicated session and never invokes interaction methods", async () => {
		const session = new FakeSpaSession();
		await discoverSpa(db, {
			targetUrl: "http://app.local/",
			maxPages: 1,
			maxRequests: 5,
			session,
		});
		expect(session.closed).toBe(true);
		expect(
			Object.keys(session).filter((key) => key === "click" || key === "submit"),
		).toEqual([]);
	});
});
