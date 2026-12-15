import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { importHar } from "../engine/import/har.js";
import { openDb } from "../engine/store/repo.js";
import {
	createApiTestApp,
	openTestWebSocket,
	TEST_API_CREDENTIAL,
} from "./helpers/api.js";

const FIXTURE = readFileSync(
	join(import.meta.dirname, "har", "juice-shop-sample.har"),
	"utf8",
);

/** @type {Array<() => Promise<void>>} */
const cleanups = [];

afterEach(async () => {
	for (const c of cleanups.reverse()) await c();
	cleanups.length = 0;
});

/**
 * Starts the API on an ephemeral port and registers shutdown.
 * @param {Parameters<typeof createApiTestApp>[0]} opts
 * @returns {Promise<{ app: ReturnType<typeof createApiTestApp>, db: import("better-sqlite3").Database, port: number }>}
 */
async function listen(opts) {
	const a = createApiTestApp(opts);
	await a.listen({ port: 0, host: "127.0.0.1" });
	const address = a.server.address();
	const port =
		typeof address === "object" && address !== null ? address.port : 0;
	cleanups.push(() => a.close());
	return { app: a, db: opts.db, port };
}

/**
 * Queue-based message reader: listeners attach once, events buffer, so
 * synchronous bursts (import emits both events in one tick) are never lost.
 * @param {Awaited<ReturnType<typeof openTestWebSocket>>} ws
 * @returns {() => Promise<any>}
 */
function reader(ws) {
	/** @type {any[]} */
	const queue = [];
	/** @type {Array<(value: any) => void>} */
	const waiters = [];
	ws.addEventListener("message", (event) => {
		const msg = JSON.parse(/** @type {MessageEvent} */ (event).data);
		const waiter = waiters.shift();
		if (waiter !== undefined) waiter(msg);
		else queue.push(msg);
	});
	return () => {
		const queued = queue.shift();
		if (queued !== undefined) return Promise.resolve(queued);
		return new Promise((resolve) => waiters.push(resolve));
	};
}

describe("WebSocket /events", () => {
	it("sends hello, then flow new/done events when a HAR is imported", async () => {
		const { db, port } = await listen({ db: openDb(":memory:") });
		const ws = await openTestWebSocket(port, {
			authorization: `Bearer ${TEST_API_CREDENTIAL}`,
		});
		const next = reader(ws);

		const hello = await next();
		expect(hello.type).toBe("hello");

		// import drives the store bus synchronously: 4 entries -> new + done each
		const summary = importHar(db, null, FIXTURE);
		expect(summary.imported).toBe(4);

		const first = await next();
		expect(first.type).toBe("flow");
		expect(first.kind).toBe("new");
		expect(first.host).toBe("localhost");
		expect(first.id).toBeGreaterThan(0);

		const done = await next();
		expect(done.type).toBe("flow");
		expect(done.kind).toBe("done");
		expect(done.state).toBe("complete");
		expect(done.id).toBe(first.id);

		// 8 events total for 4 flows (new + done each), after the hello
		const drain = [];
		for (let i = 0; i < 5; i++) drain.push(await next());
		for (const e of drain) expect(e.type).toBe("flow");

		ws.close();
	}, 10000);

	it("forwards conn_event emissions", async () => {
		const { port } = await listen({ db: openDb(":memory:") });
		const ws = await openTestWebSocket(port, {
			authorization: `Bearer ${TEST_API_CREDENTIAL}`,
		});
		const next = reader(ws);
		await next(); // hello

		const { emitConnEvent } = await import("../engine/store/bus.js");
		emitConnEvent({
			host: "pin.local",
			port: 443,
			kind: "tls_handshake_fail",
			detail: "test",
		});

		const event = await next();
		expect(event.type).toBe("conn_event");
		expect(event.kind).toBe("tls_handshake_fail");
		expect(event.host).toBe("pin.local");

		ws.close();
	}, 10000);

	it("multiple clients each receive the same events", async () => {
		const { db, port } = await listen({ db: openDb(":memory:") });
		const auth = { authorization: `Bearer ${TEST_API_CREDENTIAL}` };
		const ws1 = await openTestWebSocket(port, auth);
		const ws2 = await openTestWebSocket(port, auth);
		const next1 = reader(ws1);
		const next2 = reader(ws2);
		await next1(); // hello
		await next2(); // hello

		importHar(db, null, FIXTURE);

		const m1 = await next1();
		const m2 = await next2();
		expect(m1.type).toBe("flow");
		expect(m2.type).toBe("flow");
		expect(m1.id).toBe(m2.id);

		ws1.close();
		ws2.close();
	}, 10000);
});
