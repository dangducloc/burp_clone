import http from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	CdpBrowserSession,
	CdpConnection,
	discoverDevtoolsUrl,
	waitForDevtoolsUrl,
} from "../engine/browser/cdp.js";
import { navInScope } from "../engine/browser/recorder.js";
import {
	createFlow,
	listBrowserEvents,
	openDb,
	recordBrowserEvent,
} from "../engine/store/repo.js";

/**
 * WebSocket stand-in: records outgoing frames, lets the test push
 * incoming ones. Satisfies the CdpSocket surface.
 */
class FakeSocket {
	constructor() {
		/** @type {Array<any>} */
		this.sent = [];
		/** @type {Map<string, Set<(ev: unknown) => void>>} */
		this.listeners = new Map();
		this.closeCalled = false;
		this.autoAck = false;
	}

	/** @param {string} data */
	send(data) {
		const msg = JSON.parse(data);
		this.sent.push(msg);
		if (this.autoAck && typeof msg.id === "number") {
			this.deliver({ id: msg.id, result: {} });
		}
	}

	close() {
		this.closeCalled = true;
		this.emit("close", {});
	}

	/**
	 * @param {string} type
	 * @param {(ev: unknown) => void} cb
	 */
	addEventListener(type, cb) {
		if (!this.listeners.has(type)) this.listeners.set(type, new Set());
		this.listeners.get(type)?.add(cb);
	}

	/** @param {string} type @param {unknown} ev */
	emit(type, ev) {
		for (const cb of this.listeners.get(type) ?? []) cb(ev);
	}

	/** @param {any} msg - a CDP frame arriving from the browser */
	deliver(msg) {
		this.emit("message", { data: JSON.stringify(msg) });
	}

	/** @param {string} method @returns {Array<any>} */
	sentCalls(method) {
		return this.sent.filter((m) => m.method === method);
	}
}

describe("discoverDevtoolsUrl", () => {
	/** @type {http.Server} */
	let server;
	/** @type {number} */
	let port;

	beforeEach(async () => {
		server = http.createServer((req, res) => {
			if (req.url === "/json/version") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({ webSocketDebuggerUrl: "ws://127.0.0.1:9/ws" }),
				);
			} else {
				res.writeHead(404);
				res.end();
			}
		});
		await new Promise((resolve) =>
			server.listen(0, "127.0.0.1", () => resolve(undefined)),
		);
		port = /** @type {import("node:net").AddressInfo} */ (server.address())
			.port;
	});

	afterEach(async () => {
		await new Promise((resolve) => server.close(resolve));
	});

	it("reads the browser WebSocket URL from /json/version", async () => {
		await expect(discoverDevtoolsUrl(port)).resolves.toBe(
			"ws://127.0.0.1:9/ws",
		);
	});

	it("throws on a bad response", async () => {
		await expect(discoverDevtoolsUrl(1)).rejects.toThrow();
	});

	it("retries until the endpoint comes up", async () => {
		let failures = 2;
		server.removeAllListeners("request");
		server.on("request", (req, res) => {
			if (req.url === "/json/version" && failures > 0) {
				failures -= 1;
				res.writeHead(500);
				res.end();
				return;
			}
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ webSocketDebuggerUrl: "ws://127.0.0.1:9/ws" }));
		});
		await expect(
			waitForDevtoolsUrl(port, { tries: 10, intervalMs: 10 }),
		).resolves.toBe("ws://127.0.0.1:9/ws");
	});
});

describe("CdpConnection", () => {
	it("routes command ids to their replies", async () => {
		const socket = new FakeSocket();
		const conn = new CdpConnection(socket);
		const promise = conn.send("Target.setDiscoverTargets", { discover: true });
		const frame = socket.sent[0];
		expect(frame.method).toBe("Target.setDiscoverTargets");
		socket.deliver({ id: frame.id, result: { ok: 1 } });
		await expect(promise).resolves.toEqual({ ok: 1 });
	});

	it("rejects when CDP answers with an error", async () => {
		const socket = new FakeSocket();
		const conn = new CdpConnection(socket);
		const promise = conn.send("Bogus.command");
		socket.deliver({
			id: socket.sent[0].id,
			error: { code: -32601, message: "not found" },
		});
		await expect(promise).rejects.toThrow(/not found/);
	});

	it("dispatches events with params and sessionId", () => {
		const socket = new FakeSocket();
		const conn = new CdpConnection(socket);
		/** @type {Array<any>} */
		const seen = [];
		conn.on("Network.requestWillBeSent", (p, sessionId) => {
			seen.push({ p, sessionId });
		});
		socket.deliver({
			method: "Network.requestWillBeSent",
			params: { requestId: "r1" },
			sessionId: "s1",
		});
		expect(seen).toEqual([{ p: { requestId: "r1" }, sessionId: "s1" }]);
	});

	it("closing rejects pending commands and fires onClose", async () => {
		const socket = new FakeSocket();
		const conn = new CdpConnection(socket);
		/** @type {Array<number>} */
		const closed = [];
		conn.onClose(() => closed.push(1));
		const promise = conn.send("Slow.command", {}, undefined, 60_000);
		socket.close();
		await expect(promise).rejects.toThrow(/closed/);
		expect(closed).toEqual([1]);
	});
});

/**
 * A CdpConnection over a FakeSocket that auto-acks commands — the
 * session tests only care about what the session sends.
 * @param {Omit<import("../engine/browser/cdp.js").BrowserSessionOptions, "connection">} sessionOpts
 */
function sessionHarness(sessionOpts) {
	const socket = new FakeSocket();
	socket.autoAck = true; // commands resolve immediately in tests
	const conn = new CdpConnection(socket);
	const session = new CdpBrowserSession({ connection: conn, ...sessionOpts });
	return { socket, conn, session };
}

describe("CdpBrowserSession", () => {
	it("starts target discovery and auto-attach (flatten)", async () => {
		const { socket, session } = sessionHarness({});
		await session.start();
		expect(socket.sentCalls("Target.setDiscoverTargets").length).toBe(1);
		const auto = socket.sentCalls("Target.setAutoAttach")[0];
		expect(auto.params).toEqual({
			autoAttach: true,
			waitForDebuggerOnStart: false,
			flatten: true,
		});
	});

	it("tracks page tabs from target events", async () => {
		const { session } = sessionHarness({});
		await session.start();
		expect(session.tabs()).toEqual([]);
		// simulate the browser's target lifecycle (real CDP param shapes)
		const deliver = (
			/** @type {string} */ method,
			/** @type {any} */ params,
		) => {
			session.connection.handleMessage({
				data: JSON.stringify({ method, params }),
			});
		};
		deliver("Target.targetCreated", {
			targetInfo: {
				targetId: "T1",
				type: "page",
				url: "http://a/",
				title: "A",
			},
		});
		expect(session.tabs()).toEqual([
			{ targetId: "T1", url: "http://a/", title: "A" },
		]);
		deliver("Target.targetInfoChanged", {
			targetInfo: {
				targetId: "T1",
				type: "page",
				url: "http://b/",
				title: "B",
			},
		});
		expect(session.tabs()[0].url).toBe("http://b/");
		deliver("Target.targetDestroyed", { targetId: "T1" });
		expect(session.tabs()).toEqual([]);
	});

	it("arms the optional Fetch helper only when isInScope is supplied", async () => {
		const { socket, session } = sessionHarness({ isInScope: () => true });
		await session.start();
		socket.deliver({
			method: "Target.attachedToTarget",
			params: {
				sessionId: "s1",
				targetInfo: { targetId: "T1", type: "page", url: "http://a/" },
			},
		});
		await new Promise((r) => setTimeout(r, 0));
		for (const method of [
			"Network.enable",
			"Network.setCacheDisabled",
			"Page.enable",
			"Fetch.enable",
		]) {
			const call = socket.sentCalls(method)[0];
			expect(call, method).toBeDefined();
			expect(call.sessionId).toBe("s1");
		}
		const fetch = socket.sentCalls("Fetch.enable")[0];
		expect(fetch.params.patterns).toEqual([
			{ requestStage: "Request", resourceType: "Document" },
		]);
		const cache = socket.sentCalls("Network.setCacheDisabled")[0];
		expect(cache.params).toEqual({ cacheDisabled: true });
	});

	it("finishes attachment setup before tool-driven navigation", async () => {
		const { socket, session } = sessionHarness({
			fetchPatterns: [{ requestStage: "Request" }],
		});
		await session.start();
		const send = socket.send.bind(socket);
		socket.send = (data) => {
			const msg = JSON.parse(data);
			if (msg.method === "Network.enable") socket.sent.push(msg);
			else send(data);
		};
		socket.deliver({
			method: "Target.targetCreated",
			params: {
				targetInfo: { targetId: "T1", type: "page", url: "about:blank" },
			},
		});
		socket.deliver({
			method: "Target.attachedToTarget",
			params: {
				sessionId: "s1",
				targetInfo: { targetId: "T1", type: "page", url: "about:blank" },
			},
		});

		const navigation = session.navigate("http://a/");
		await new Promise((resolve) => setTimeout(resolve, 0));
		const networkEnable = socket.sentCalls("Network.enable")[0];
		socket.deliver({ id: networkEnable.id, result: {} });
		await navigation;

		const methods = socket.sent.map((call) => call.method);
		expect(methods.indexOf("Fetch.enable")).toBeGreaterThanOrEqual(0);
		expect(methods.indexOf("Fetch.enable")).toBeLessThan(
			methods.indexOf("Page.navigate"),
		);
	});

	it("observes without Fetch in the production recorder configuration", async () => {
		const { socket, session } = sessionHarness({});
		await session.start();
		socket.deliver({
			method: "Target.attachedToTarget",
			params: {
				sessionId: "s1",
				targetInfo: { targetId: "T1", type: "page", url: "http://a/" },
			},
		});
		await new Promise((r) => setTimeout(r, 0));
		expect(socket.sentCalls("Network.enable")).toHaveLength(1);
		expect(socket.sentCalls("Page.enable")).toHaveLength(1);
		expect(socket.sentCalls("Fetch.enable")).toHaveLength(0);
	});

	it("ignores non-page targets (devtools, browser extensions)", async () => {
		const { socket, session } = sessionHarness({});
		await session.start();
		socket.deliver({
			method: "Target.attachedToTarget",
			params: {
				sessionId: "s2",
				targetInfo: { targetId: "T2", type: "browser", url: "" },
			},
		});
		await new Promise((r) => setTimeout(r, 0));
		expect(socket.sentCalls("Network.enable").length).toBe(0);
	});

	it("feeds HTTP(S) requests to onRequest with the owning tab", async () => {
		/** @type {Array<any>} */
		const requests = [];
		const { socket, session } = sessionHarness({
			onRequest: (info) => requests.push(info),
		});
		await session.start();
		socket.deliver({
			method: "Target.attachedToTarget",
			params: {
				sessionId: "s1",
				targetInfo: { targetId: "T1", type: "page", url: "http://a/" },
			},
		});
		await new Promise((r) => setTimeout(r, 0));
		socket.deliver({
			method: "Network.requestWillBeSent",
			sessionId: "s1",
			params: {
				requestId: "r1",
				frameId: "f1",
				type: "Document",
				initiator: { type: "other" },
				request: { url: "https://a.example/x?y=1", method: "GET" },
			},
		});
		socket.deliver({
			method: "Network.requestWillBeSent",
			sessionId: "s1",
			params: {
				requestId: "r2",
				request: { url: "about:blank", method: "GET" },
			},
		});
		expect(requests.length).toBe(1); // about:blank is not HTTP
		expect(requests[0]).toEqual({
			tabId: "T1",
			frameId: "f1",
			requestId: "r1",
			url: "https://a.example/x?y=1",
			method: "GET",
			resourceType: "Document",
			initiator: { type: "other" },
		});
	});

	it("optional helper fails out-of-scope documents and continues the rest", async () => {
		/** @type {Array<any>} */
		const blocked = [];
		const { socket, session } = sessionHarness({
			isInScope: (url) => !url.includes("evil"),
			onNavBlocked: (info) => blocked.push(info),
		});
		await session.start();
		socket.deliver({
			method: "Target.attachedToTarget",
			params: {
				sessionId: "s1",
				targetInfo: { targetId: "T1", type: "page", url: "http://a/" },
			},
		});
		await new Promise((r) => setTimeout(r, 0));
		socket.deliver({
			method: "Fetch.requestPaused",
			sessionId: "s1",
			params: {
				requestId: "p1",
				frameId: "f1",
				request: { url: "https://evil.example/", method: "GET" },
			},
		});
		await new Promise((r) => setTimeout(r, 0));
		expect(socket.sentCalls("Fetch.failRequest")[0].params).toEqual({
			requestId: "p1",
			errorReason: "BlockedByClient",
		});
		expect(blocked).toEqual([
			{
				tabId: "T1",
				frameId: "f1",
				url: "https://evil.example/",
				method: "GET",
			},
		]);
		socket.deliver({
			method: "Fetch.requestPaused",
			sessionId: "s1",
			params: {
				requestId: "p2",
				request: { url: "https://ok.example/", method: "GET" },
			},
		});
		await new Promise((r) => setTimeout(r, 0));
		expect(socket.sentCalls("Fetch.continueRequest")[0].params).toEqual({
			requestId: "p2",
		});
	});

	it("optional helper fails open when the scope callback throws", async () => {
		const { socket, session } = sessionHarness({
			isInScope: () => {
				throw new Error("boom");
			},
		});
		await session.start();
		socket.deliver({
			method: "Fetch.requestPaused",
			sessionId: "s1",
			params: {
				requestId: "p1",
				request: { url: "https://a.example/", method: "GET" },
			},
		});
		await new Promise((r) => setTimeout(r, 0));
		expect(socket.sentCalls("Fetch.continueRequest").length).toBe(1);
		expect(socket.sentCalls("Fetch.failRequest").length).toBe(0);
	});
});

// ADR-29: these are unit tests of an optional scope callback, not evidence
// that createBrowserRecorder blocks navigation. Production supplies no callback.
describe("navInScope optional navigation-block helper", () => {
	it("allows everything when no include rule exists (ADR-9)", () => {
		const db = openDb(":memory:");
		expect(navInScope(db, "https://anything.example/")).toBe(true);
	});

	it("evaluates include/exclude rules against the URL", () => {
		const db = openDb(":memory:");
		db.prepare(
			"INSERT INTO scope_rule (kind, host_regex, enabled, note) VALUES ('include', 'lab\\.local', 1, '')",
		).run();
		expect(navInScope(db, "http://lab.local:3000/x?y=1")).toBe(true);
		expect(navInScope(db, "https://evil.example/")).toBe(false);
		db.prepare(
			"INSERT INTO scope_rule (kind, host_regex, enabled, note) VALUES ('exclude', 'blocked\\.lab\\.local', 1, '')",
		).run();
		expect(navInScope(db, "http://blocked.lab.local/")).toBe(false);
	});

	it("matches the hostname without the port (anchored rules)", () => {
		// regression: u.host carries ":3000", so ^...$ patterns never
		// matched and in-scope lab pages were blocked
		const db = openDb(":memory:");
		db.prepare(
			"INSERT INTO scope_rule (kind, host_regex, enabled, note) VALUES ('include', '^127\\.0\\.0\\.1$', 1, '')",
		).run();
		expect(navInScope(db, `http://127.0.0.1:3000/page`)).toBe(true);
		expect(navInScope(db, "http://example.com/")).toBe(false);
	});
});

describe("browser_event storage (migration 003)", () => {
	it("records correlations and blocked navigations, newest first", () => {
		const db = openDb(":memory:");
		const flowId = createFlow(db, {
			source: "proxy",
			scheme: "http",
			host: "localhost",
			port: 3000,
			method: "GET",
			target: "/",
			reqHead: Buffer.from("GET / HTTP/1.1\r\n\r\n"),
		});
		recordBrowserEvent(db, {
			kind: "correlation",
			flowId,
			tabId: "T1",
			frameId: "F1",
			requestId: "R1",
			resourceType: "Document",
			initiator: "{}",
			confidence: 0.9,
			tsMs: 100,
		});
		recordBrowserEvent(db, {
			kind: "nav_blocked",
			tabId: "T1",
			url: "https://evil.example/",
			confidence: 1,
			tsMs: 200,
		});
		const all = listBrowserEvents(db);
		expect(all.length).toBe(2);
		expect(all[0].kind).toBe("nav_blocked");
		expect(all[0].url).toBe("https://evil.example/");
		expect(all[0].ts_ms).toBe(200);
		expect(all[1].kind).toBe("correlation");
		expect(all[1].flow_id).toBe(flowId);
		expect(all[1].confidence).toBeCloseTo(0.9);
		const byFlow = listBrowserEvents(db, { flowId });
		expect(byFlow.length).toBe(1);
		expect(byFlow[0].kind).toBe("correlation");
	});
});
