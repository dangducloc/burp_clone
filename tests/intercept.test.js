import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createApiApp } from "../engine/api/rest.js";
import { InterceptQueue } from "../engine/pipeline/intercept.js";
import { startProxyListener } from "../engine/proxy/listener.js";
import { addRule, openDb } from "../engine/store/repo.js";

/** @type {Array<() => Promise<void>>} */
const cleanups = [];
afterEach(async () => {
	for (const c of cleanups.reverse()) await c();
	cleanups.length = 0;
});

/**
 * Local origin echoing the request head it received.
 * @param {(seen: string) => void} onSeen
 * @returns {Promise<number>} port
 */
async function echoOrigin(onSeen) {
	const origin = net.createServer((sock) => {
		/** @type {Buffer[]} */
		const chunks = [];
		sock.on("data", (d) => {
			chunks.push(/** @type {Buffer} */ (d));
			const seen = Buffer.concat(chunks).toString("latin1");
			if (seen.includes("\r\n\r\n")) {
				onSeen(seen);
				sock.write(
					Buffer.from(
						"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nX-Origin: yes\r\n\r\nok",
						"latin1",
					),
				);
			}
		});
	});
	await new Promise((resolve) =>
		origin.listen(0, "127.0.0.1", () => resolve(undefined)),
	);
	const port = /** @type {import("node:net").AddressInfo} */ (origin.address())
		.port;
	cleanups.push(
		() => new Promise((resolve) => origin.close(() => resolve(undefined))),
	);
	return port;
}

/**
 * Sends one request through the proxy and resolves with the response bytes.
 * @param {number} proxyPort
 * @param {number} originPort
 * @param {string} [path]
 * @returns {Promise<Buffer>}
 */
function viaProxy(proxyPort, originPort, path = "/x") {
	return new Promise((resolve, reject) => {
		const client = net.connect(proxyPort, "127.0.0.1");
		/** @type {Buffer[]} */
		const parts = [];
		client.on("data", (d) => parts.push(/** @type {Buffer} */ (d)));
		client.on("error", reject);
		client.on("close", () => resolve(Buffer.concat(parts)));
		client.write(
			Buffer.from(
				`GET http://127.0.0.1:${originPort}${path} HTTP/1.1\r\nHost: 127.0.0.1:${originPort}\r\nConnection: close\r\n\r\n`,
				"latin1",
			),
		);
	});
}

async function setup(interceptOpts = {}) {
	const db = openDb(":memory:");
	const queue = new InterceptQueue(interceptOpts);
	const proxy = await startProxyListener({ port: 0, db, intercept: queue });
	cleanups.push(proxy.close);
	return { db, queue, proxy };
}

/**
 * Forwards every response hold as it appears — the response side of an
 * intercepted exchange is held too, so request-only tests must drain it.
 * @param {InterceptQueue} queue
 * @returns {Promise<void>}
 */
function drainResponses(queue) {
	return (async () => {
		for (let i = 0; i < 100; i++) {
			const held = queue.list().find((it) => it.kind === "response");
			if (held !== undefined) queue.forward(held.id);
			await new Promise((r) => setTimeout(r, 50));
		}
	})();
}

describe("intercept via the proxy", () => {
	it("holds the request until the user forwards it", async () => {
		/** @type {string | undefined} */
		let seen;
		const originPort = await echoOrigin((s) => {
			seen = s;
		});
		const { queue, proxy } = await setup();
		queue.setEnabled(true);

		const responsePromise = viaProxy(proxy.port, originPort);
		const draining = drainResponses(queue);
		await new Promise((r) => setTimeout(r, 150));
		expect(seen).toBeUndefined(); // origin has not seen anything yet
		expect(queue.size).toBe(1);
		const id = queue.list()[0]?.id;
		expect(id).toBeGreaterThan(0);

		queue.forward(/** @type {number} */ (id));
		const res = await responsePromise;
		expect(seen).toContain("GET /x HTTP/1.1");
		expect(res.toString("latin1")).toContain("200 OK");
		void draining;
	}, 10000);

	it("edited bytes reach the origin verbatim", async () => {
		/** @type {string | undefined} */
		let seen;
		const originPort = await echoOrigin((s) => {
			seen = s;
		});
		const { queue, proxy } = await setup();
		queue.setEnabled(true);

		const responsePromise = viaProxy(proxy.port, originPort, "/orig");
		const draining = drainResponses(queue);
		await new Promise((r) => setTimeout(r, 150));
		const id = /** @type {number} */ (queue.list()[0]?.id);
		const raw = queue.get(id)?.raw.toString("latin1") ?? "";
		const edited = Buffer.from(raw.replace("/orig", "/haxed"), "latin1");
		queue.forward(id, edited);

		await responsePromise;
		expect(seen).toContain("GET /haxed HTTP/1.1");
		void draining;
	}, 10000);

	it("drop means the origin never sees the request and the flow is aborted", async () => {
		/** @type {string | undefined} */
		let seen;
		const originPort = await echoOrigin((s) => {
			seen = s;
		});
		const { db, queue, proxy } = await setup();
		queue.setEnabled(true);

		const responsePromise = viaProxy(proxy.port, originPort);
		await new Promise((r) => setTimeout(r, 150));
		const id = /** @type {number} */ (queue.list()[0]?.id);
		queue.drop(id);
		await responsePromise;

		expect(seen).toBeUndefined();
		const { listFlows } = await import("../engine/store/repo.js");
		await new Promise((r) => setTimeout(r, 120));
		const flow = listFlows(db)[0];
		expect(flow?.state).toBe("aborted");
		expect(flow?.error).toBe("dropped-in-intercept");
	});

	it("a held connection does not stall a second connection", async () => {
		const originPort = await echoOrigin(() => {});
		const { queue, proxy } = await setup();
		queue.setEnabled(true);

		const first = viaProxy(proxy.port, originPort, "/held");
		await new Promise((r) => setTimeout(r, 150));
		expect(queue.size).toBe(1);

		// second request flows through a *new* connection with its own hold
		// slot — proving no cross-connection blocking
		const second = viaProxy(proxy.port, originPort, "/second");
		const draining = drainResponses(queue);
		await new Promise((r) => setTimeout(r, 150));
		expect(queue.size).toBe(2);

		const ids = queue.list().map((i) => i.id);
		for (const id of ids) queue.forward(id);
		const [r1, r2] = await Promise.all([first, second]);
		expect(r1.toString("latin1")).toContain("200 OK");
		expect(r2.toString("latin1")).toContain("200 OK");
		void draining;
	}, 10000);

	it("holds responses too; forward delivers the (edited) bytes", async () => {
		const originPort = await echoOrigin(() => {});
		const { queue, proxy } = await setup();
		queue.setEnabled(true);

		const responsePromise = viaProxy(proxy.port, originPort);
		// request arrives first
		await new Promise((r) => setTimeout(r, 150));
		queue.forward(/** @type {number} */ (queue.list()[0]?.id));
		// now the response is held
		await new Promise((r) => setTimeout(r, 150));
		const held = queue.list().find((i) => i.kind === "response");
		expect(held).toBeDefined();
		const id = /** @type {number} */ (held?.id);
		const raw = queue.get(id)?.raw.toString("latin1") ?? "";
		queue.forward(
			id,
			Buffer.from(raw.replace("X-Origin: yes", "X-Origin: edited"), "latin1"),
		);

		const res = (await responsePromise).toString("latin1");
		expect(res).toContain("X-Origin: edited");
	});

	it("auto-forwards on timeout so nothing hangs forever", async () => {
		const originPort = await echoOrigin(() => {});
		const { queue, proxy } = await setup({ timeoutMs: 200 });

		queue.setEnabled(true);
		const responsePromise = viaProxy(proxy.port, originPort);
		const res = await responsePromise; // nobody clicked — timeout saved it
		expect(res.toString("latin1")).toContain("200 OK");
		expect(queue.size).toBe(0);
	});
});

describe("match & replace via the proxy", () => {
	it("request rules rewrite what the origin sees", async () => {
		/** @type {string | undefined} */
		let seen;
		const originPort = await echoOrigin((s) => {
			seen = s;
		});
		const db = openDb(":memory:");
		addRule(db, {
			target: "request",
			regex: "GET /x",
			replacement: "GET /rewritten",
		});
		const proxy = await startProxyListener({ port: 0, db });
		cleanups.push(proxy.close);

		await viaProxy(proxy.port, originPort);
		expect(seen).toContain("GET /rewritten HTTP/1.1");
	});

	it("response rules rewrite what the browser receives", async () => {
		const originPort = await echoOrigin(() => {});
		const db = openDb(":memory:");
		addRule(db, {
			target: "response",
			regex: "X-Origin: yes",
			replacement: "X-Origin: mangled",
		});
		const proxy = await startProxyListener({ port: 0, db });
		cleanups.push(proxy.close);

		const res = (await viaProxy(proxy.port, originPort)).toString("latin1");
		expect(res).toContain("X-Origin: mangled");
	});
});

describe("intercept + rules API", () => {
	it("drives the queue over REST", async () => {
		const db = openDb(":memory:");
		const queue = new InterceptQueue();
		const app = createApiApp({ db, intercept: queue });
		cleanups.push(() => app.close());

		const off = await app.inject({
			method: "PUT",
			url: "/v1/intercept/enabled",
			payload: { enabled: true },
		});
		expect(off.json()).toEqual({ enabled: true });

		const item = queue.hold(
			"request",
			{ host: "h" },
			Buffer.from("abc", "latin1"),
		);
		const list = await (
			await app.inject({ method: "GET", url: "/v1/intercept" })
		).json();
		expect(list.items).toHaveLength(1);

		const detail = await (
			await app.inject({ method: "GET", url: `/v1/intercept/${item.id}` })
		).json();
		expect(Buffer.from(detail.item.raw_b64, "base64").toString()).toBe("abc");

		const fwd = await app.inject({
			method: "POST",
			url: `/v1/intercept/${item.id}/forward`,
			payload: { raw_b64: Buffer.from("zzz", "latin1").toString("base64") },
		});
		expect(fwd.json()).toEqual({ forwarded: 1 });
		const outcome = await item.settled;
		expect(outcome.raw.toString()).toBe("zzz");

		const rules = await app.inject({
			method: "POST",
			url: "/v1/rules",
			payload: { target: "request", regex: "(?!x)", replacement: "" },
		});
		expect(rules.statusCode).toBe(400); // RE2 rejects lookahead
	});

	it("rules CRUD over REST", async () => {
		const db = openDb(":memory:");
		const app = createApiApp({ db });
		cleanups.push(() => app.close());

		const created = await app.inject({
			method: "POST",
			url: "/v1/rules",
			payload: { target: "header", regex: "foo", replacement: "bar" },
		});
		expect(created.statusCode).toBe(201);
		const id = created.json().id;

		const list = await (
			await app.inject({ method: "GET", url: "/v1/rules" })
		).json();
		expect(list.rules).toHaveLength(1);

		const toggled = await app.inject({
			method: "PATCH",
			url: `/v1/rules/${id}`,
			payload: { enabled: false },
		});
		expect(toggled.json()).toEqual({ id, enabled: false });

		const gone = await app.inject({ method: "DELETE", url: `/v1/rules/${id}` });
		expect(gone.json()).toEqual({ deleted: 1 });
	});
});
