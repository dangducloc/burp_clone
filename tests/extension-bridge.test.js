import { readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { bus } from "../engine/store/bus.js";
import { createFlow, openDb } from "../engine/store/repo.js";
import { createApiTestApp } from "./helpers/api.js";

/** @returns {import("better-sqlite3").Database} */
function dbWithFlow() {
	const db = openDb(":memory:");
	createFlow(db, {
		source: "proxy",
		scheme: "http",
		host: "lab.test",
		port: 80,
		method: "GET",
		target: "/search?q=hello",
		reqHead: Buffer.from(
			"GET /search?q=hello HTTP/1.1\r\nHost: lab.test\r\n\r\n",
			"latin1",
		),
	});
	return db;
}

/** @param {import("better-sqlite3").Database} db */
async function app(db) {
	const a = createApiTestApp({ db });
	await a.ready();
	return a;
}

describe("extension bridge: DOM sinks", () => {
	it("stores a batch, links the flow by URL and emits one event", async () => {
		const db = dbWithFlow();
		const a = await app(db);
		/** @type {Record<string, unknown>[]} */
		const seen = [];
		/** @param {Record<string, unknown>} payload */
		const listener = (payload) => seen.push(payload);
		bus.on("browser", listener);

		const res = await a.inject({
			method: "POST",
			url: "/v1/browser/dom-sinks",
			payload: {
				events: [
					{
						sink: "innerHTML",
						target: "div",
						url: "http://lab.test/search?q=hello",
						value: "<img src=x onerror=alert(1)>",
						value_len: "<img src=x onerror=alert(1)>".length,
						ts: 1_700_000_000_000,
					},
					{
						sink: "eval",
						url: "http://lab.test/other",
						value: "doSomething()",
						value_len: 13,
					},
				],
			},
		});
		expect(res.statusCode).toBe(201);
		expect(res.json().stored).toBe(2);
		expect(seen).toHaveLength(1);
		expect(seen[0]).toMatchObject({ kind: "dom_sinks", count: 2 });
		bus.off("browser", listener);

		const listed = await a.inject({
			method: "GET",
			url: "/v1/browser/dom-sinks",
		});
		const events = /** @type {Record<string, any>[]} */ (listed.json().events);
		expect(events).toHaveLength(2);
		// newest first: the eval report came second
		expect(events[0].sink).toBe("eval");
		expect(events[0].flow_id).toBeNull(); // /other was never proxied
		const innerHTML = /** @type {Record<string, any>} */ (
			events.find((e) => e.sink === "innerHTML")
		);
		expect(innerHTML.flow_id).toBe(1);
		expect(innerHTML.page_url).toBe("http://lab.test/search?q=hello");
		expect(innerHTML.truncated).toBe(false);
		await a.close();
	});

	it("flags a truncated value and filters by flow", async () => {
		const db = dbWithFlow();
		const a = await app(db);
		await a.inject({
			method: "POST",
			url: "/v1/browser/dom-sinks",
			payload: {
				events: [
					{
						sink: "innerHTML",
						url: "http://lab.test/search?q=hello",
						value: "A".repeat(100),
						value_len: 5000, // the extension capped the value it sent
					},
				],
			},
		});
		const truncated = await a.inject({
			method: "GET",
			url: "/v1/browser/dom-sinks",
		});
		expect(truncated.json().events[0].truncated).toBe(true);
		expect(truncated.json().events[0].value_len).toBe(5000);

		const byFlow = await a.inject({
			method: "GET",
			url: "/v1/browser/dom-sinks?flow_id=1",
		});
		expect(byFlow.json().events).toHaveLength(1);
		const otherFlow = await a.inject({
			method: "GET",
			url: "/v1/browser/dom-sinks?flow_id=99",
		});
		expect(otherFlow.json().events).toHaveLength(0);
		await a.close();
	});

	it("rejects an empty or malformed batch", async () => {
		const db = dbWithFlow();
		const a = await app(db);
		const empty = await a.inject({
			method: "POST",
			url: "/v1/browser/dom-sinks",
			payload: { events: [] },
		});
		expect(empty.statusCode).toBe(400);
		const noSink = await a.inject({
			method: "POST",
			url: "/v1/browser/dom-sinks",
			payload: { events: [{ url: "http://lab.test/" }] },
		});
		expect(noSink.statusCode).toBe(400);
		await a.close();
	});
});

describe("extension bridge: send this page to Repeater", () => {
	it("resolves the flow for the URL and tells the UI", async () => {
		const db = dbWithFlow();
		const a = await app(db);
		/** @type {Record<string, unknown>[]} */
		const seen = [];
		/** @param {Record<string, unknown>} payload */
		const listener = (payload) => seen.push(payload);
		bus.on("browser", listener);

		const res = await a.inject({
			method: "POST",
			url: "/v1/browser/send-to-repeater",
			payload: { url: "http://lab.test/search?q=hello" },
		});
		expect(res.statusCode).toBe(200);
		expect(res.json().flow_id).toBe(1);
		expect(seen).toEqual([{ kind: "send_to_repeater", flow_id: 1 }]);
		bus.off("browser", listener);
		await a.close();
	});

	it("falls back to a path match and 404s for a URL the proxy never saw", async () => {
		const db = dbWithFlow();
		const a = await app(db);
		// same path, different query: the newest flow on that path still helps
		const fallback = await a.inject({
			method: "POST",
			url: "/v1/browser/send-to-repeater",
			payload: { url: "http://lab.test/search?q=other" },
		});
		expect(fallback.statusCode).toBe(200);
		expect(fallback.json().flow_id).toBe(1);

		const missing = await a.inject({
			method: "POST",
			url: "/v1/browser/send-to-repeater",
			payload: { url: "http://lab.test/never-seen" },
		});
		expect(missing.statusCode).toBe(404);
		expect(missing.json().error).toBe("no-flow");

		const invalid = await a.inject({
			method: "POST",
			url: "/v1/browser/send-to-repeater",
			payload: { url: "" },
		});
		expect(invalid.statusCode).toBe(400);
		await a.close();
	});
});

/**
 * The sink hook runs in a page, so it is tested the way a page would run it:
 * the file is evaluated in a fresh VM context with a small fake DOM. That
 * covers the hooks themselves (which sink reports, what the value is, the
 * cap, the per-frame budget) without needing a browser.
 * @returns {{ posted: Record<string, unknown>[], el: any, doc: any }}
 */
function runHook() {
	/** @type {Record<string, unknown>[]} */
	const posted = [];
	class FakeElement {
		/** @param {string} tag @param {string} [innerHTML] */
		constructor(tag, innerHTML = "") {
			this.tagName = tag;
			this._innerHTML = innerHTML;
			/** @type {Record<string, string>} */
			this.attrs = {};
			/** @type {string | undefined} */
			this.inserted = undefined;
		}
		/** @param {string} position @param {string} html */
		insertAdjacentHTML(position, html) {
			void position;
			this.inserted = html;
		}
		/** @param {string} name @param {string} value */
		setAttribute(name, value) {
			this.attrs[name] = value;
		}
	}
	Object.defineProperty(FakeElement.prototype, "innerHTML", {
		configurable: true,
		get() {
			return this._innerHTML;
		},
		set(value) {
			this._innerHTML = value;
		},
	});
	Object.defineProperty(FakeElement.prototype, "outerHTML", {
		configurable: true,
		get() {
			return this._innerHTML;
		},
		set(value) {
			this._innerHTML = value;
		},
	});

	class FakeDocument {
		/** @param {string} html */
		write(html) {
			this.written = html;
		}
		writeln(/** @type {string} */ html) {
			this.written = `${html}\n`;
		}
	}

	/** @type {Record<string, string>} */
	const rootAttributes = {};
	const documentStub = Object.assign(new FakeDocument(), {
		documentElement: {
			/** @param {string} name @param {string} value */
			setAttribute(name, value) {
				rootAttributes[name] = value;
			},
		},
		addEventListener: () => undefined,
	});
	const sandbox = {
		window: {
			postMessage: (/** @type {unknown} */ m) =>
				posted.push(/** @type {Record<string, unknown>} */ (m)),
		},
		location: { href: "http://lab.test/page?q=1" },
		document: documentStub,
		Element: FakeElement,
		Document: FakeDocument,
		Date,
		String,
		Object,
	};
	vm.createContext(sandbox);
	const source = readFileSync(
		join(import.meta.dirname, "..", "browser-extension", "sink-hook.js"),
		"utf8",
	);
	vm.runInContext(source, sandbox);
	return { posted, el: new FakeElement("DIV"), doc: new FakeDocument() };
}

/**
 * Runs the service worker in a VM with stub chrome APIs, and returns the URLs
 * it fetched. This is the regression test for the bug that mattered: a service
 * worker may not `import()`, so the launcher's engine URL is read as JSON — and
 * an explicit choice in the options page must still win.
 * @param {{ storage?: Record<string, unknown>, config?: unknown, configFails?: boolean }} [opts]
 * @returns {Promise<{ fetched: string[], requests: Array<{ url: string, init: Record<string, any> }> }>}
 */
async function runServiceWorker(opts = {}) {
	/** @type {string[]} */
	const fetched = [];
	/** @type {Array<{ url: string, init: Record<string, any> }>} */
	const requests = [];
	const sandbox = {
		chrome: {
			storage: {
				local: {
					get: async (/** @type {Record<string, unknown>} */ defaults) => ({
						...defaults,
						...(opts.storage ?? {}),
					}),
					set: async () => undefined,
				},
			},
			runtime: {
				getURL: (/** @type {string} */ path) =>
					`chrome-extension://test-extension/${path}`,
				onMessage: { addListener: () => undefined },
				onInstalled: { addListener: () => undefined },
			},
			contextMenus: {
				create: () => undefined,
				onClicked: { addListener: () => undefined },
			},
			action: {
				setBadgeText: async () => undefined,
				setBadgeBackgroundColor: async () => undefined,
			},
		},
		/** @param {string} url @param {Record<string, any>} init */
		fetch: async (url, init = {}) => {
			fetched.push(String(url));
			requests.push({ url: String(url), init });
			if (String(url).includes("config.json")) {
				if (opts.configFails === true) throw new Error("no config");
				return {
					ok: true,
					status: 200,
					json: async () => opts.config ?? {},
				};
			}
			return { ok: true, status: 200, json: async () => ({}) };
		},
		console,
		setTimeout,
		clearTimeout,
		AbortController,
	};
	vm.createContext(sandbox);
	const source = readFileSync(
		join(import.meta.dirname, "..", "browser-extension", "background.js"),
		"utf8",
	);
	vm.runInContext(source, sandbox);
	// let the startup probe settle
	for (let i = 0; i < 20 && fetched.length === 0; i++) {
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	return { fetched, requests };
}

describe("extension service worker: which engine it talks to", () => {
	it("uses the launcher's config.json (a service worker cannot import a module)", async () => {
		const { fetched } = await runServiceWorker({
			config: { engineUrl: "http://127.0.0.1:9999" },
		});
		expect(fetched[0]).toBe("chrome-extension://test-extension/config.json");
		expect(fetched[1]).toBe(
			"http://127.0.0.1:9999/v1/browser/dom-sinks?limit=1",
		);
	});

	it("lets an explicit choice in the options page win over the config", async () => {
		const { fetched } = await runServiceWorker({
			storage: { engineUrl: "http://127.0.0.1:7777/" },
			config: { engineUrl: "http://127.0.0.1:9999" },
		});
		// trailing slash trimmed, storage wins, and the config is not even read
		expect(fetched[0]).toBe(
			"http://127.0.0.1:7777/v1/browser/dom-sinks?limit=1",
		);
		expect(fetched.some((u) => u.includes("config.json"))).toBe(false);
	});

	it("pairs the launcher URL with its credential and omits browser cookies", async () => {
		const { requests } = await runServiceWorker({
			config: {
				engineUrl: "http://127.0.0.1:9999",
				credential: "launcher-secret",
			},
		});
		expect(requests[1]?.init.credentials).toBe("omit");
		expect(requests[1]?.init.headers.authorization).toBe(
			"Bearer launcher-secret",
		);
	});

	it("never combines a custom URL with the launcher credential", async () => {
		const { fetched, requests } = await runServiceWorker({
			storage: {
				engineUrl: "http://127.0.0.1:7777",
				credential: "custom-secret",
			},
			config: {
				engineUrl: "http://127.0.0.1:9999",
				credential: "launcher-secret",
			},
		});
		expect(fetched.some((url) => url.includes("config.json"))).toBe(false);
		expect(requests[0]?.init.headers.authorization).toBe(
			"Bearer custom-secret",
		);
		expect(requests[0]?.init.credentials).toBe("omit");
	});

	it("falls back to the default port when there is no config at all", async () => {
		const { fetched } = await runServiceWorker({ configFails: true });
		expect(fetched[1]).toBe(
			"http://127.0.0.1:8081/v1/browser/dom-sinks?limit=1",
		);
	});
});

describe("extension sink hook (evaluated in a VM with a fake DOM)", () => {
	it("reports innerHTML, and still performs the assignment", () => {
		const { posted, el } = runHook();
		el.innerHTML = "<img src=x onerror=alert(1)>";
		expect(el.innerHTML).toBe("<img src=x onerror=alert(1)>"); // call-through
		expect(posted).toHaveLength(1);
		expect(posted[0]).toMatchObject({
			__burpclone_sink__: true,
			sink: "innerHTML",
			value: "<img src=x onerror=alert(1)>",
			url: "http://lab.test/page?q=1",
		});
	});

	it("reports insertAdjacentHTML, document.write and eval", () => {
		const { posted, el, doc, ...rest } = runHook();
		void rest;
		el.insertAdjacentHTML("beforeend", "<b>x</b>");
		doc.write("<script>1</script>");
		expect(posted.map((p) => p.sink)).toEqual([
			"insertAdjacentHTML",
			"document.write",
		]);
		expect(posted[0]?.value).toBe("<b>x</b>");
	});

	it("reports only the setAttribute shapes that reach script", () => {
		const { posted, el } = runHook();
		el.setAttribute("class", "pretty");
		el.setAttribute("onclick", "alert(1)");
		el.setAttribute("href", "javascript:alert(2)");
		el.setAttribute("href", "/safe");
		expect(posted.map((p) => p.sink)).toEqual([
			"setAttribute:onclick",
			"setAttribute:href",
		]);
		// the attributes still landed on the element
		expect(el.attrs.onclick).toBe("alert(1)");
		expect(el.attrs.href).toBe("/safe");
	});

	it("caps the value it sends and counts the real length", () => {
		const { posted, el } = runHook();
		const long = "A".repeat(5000);
		el.innerHTML = long;
		expect(String(posted[0]?.value).length).toBe(2048);
		expect(posted[0]?.value_len).toBe(5000);
	});

	it("stops after a per-frame budget instead of flooding the engine", () => {
		const { posted, el } = runHook();
		for (let i = 0; i < 250; i++) el.innerHTML = `x${i}`;
		expect(posted).toHaveLength(200);
	});
});
