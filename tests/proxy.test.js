import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { startProxyListener } from "../engine/proxy/listener.js";
import { listFlows, openDb } from "../engine/store/repo.js";

/** @type {Array<() => Promise<void>>} */
const cleanups = [];

afterEach(async () => {
	for (const c of cleanups.reverse()) await c();
	cleanups.length = 0;
});

/**
 * @param {(sock: net.Socket) => void} onConnection
 * @returns {Promise<{ server: net.Server, port: number }>}
 */
async function listenServer(onConnection) {
	const server = net.createServer(onConnection);
	await new Promise((resolve) =>
		server.listen(0, "127.0.0.1", () => resolve(undefined)),
	);
	const address = server.address();
	const port =
		typeof address === "object" && address !== null ? address.port : 0;
	cleanups.push(
		() =>
			new Promise((resolve) => {
				server.close(() => resolve(undefined));
			}),
	);
	return { server, port };
}

/**
 * @param {() => boolean} check
 * @param {number} [ms]
 * @returns {Promise<void>}
 */
async function waitFor(check, ms = 3000) {
	const start = Date.now();
	while (!check()) {
		if (Date.now() - start > ms) throw new Error("waitFor timeout");
		await new Promise((r) => setTimeout(r, 10));
	}
}

const ORIGIN_RESPONSE = Buffer.from(
	"HTTP/1.1 200 OK\r\nContent-Length: 5\r\nX-Test: y\r\n\r\nhello",
	"latin1",
);

describe("proxy listener", () => {
	it("forwards a GET through the proxy, records raw bytes, rewrites to origin-form", async () => {
		/** @type {Buffer[]} */
		const originSeen = [];
		const origin = await listenServer((sock) => {
			sock.on("data", (d) => {
				originSeen.push(/** @type {Buffer} */ (d));
				sock.write(ORIGIN_RESPONSE);
			});
		});
		const db = openDb(":memory:");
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

		const request = Buffer.from(
			`GET http://127.0.0.1:${origin.port}/x?q=1 HTTP/1.1\r\nHost: 127.0.0.1:${origin.port}\r\nUser-Agent: bc-test\r\n\r\n`,
			"latin1",
		);
		client.write(request);

		await waitFor(() => Buffer.concat(parts).includes(Buffer.from("hello")));
		await waitFor(() => listFlows(db).length === 1);

		const received = Buffer.concat(parts);
		expect(received.equals(ORIGIN_RESPONSE)).toBe(true);

		const seen = Buffer.concat(originSeen).toString("latin1");
		expect(seen.startsWith(`GET /x?q=1 HTTP/1.1\r\n`)).toBe(true);
		expect(seen).toContain(`Host: 127.0.0.1:${origin.port}\r\n`);

		const flow = listFlows(db)[0];
		expect(flow.state).toBe("complete");
		expect(flow.status).toBe(200);
		expect(flow.source).toBe("proxy");
		expect(flow.host).toBe("127.0.0.1");
		expect(flow.port).toBe(origin.port);
		expect(flow.method).toBe("GET");
		expect(flow.path).toBe("/x?q=1");
		expect(flow.in_scope).toBe(0);
		expect(
			Buffer.from(/** @type {Buffer} */ (flow.req_raw)).equals(request),
		).toBe(true);
		expect(
			Buffer.from(/** @type {Buffer} */ (flow.res_raw)).equals(ORIGIN_RESPONSE),
		).toBe(true);
		expect(flow.duration_ms).toBeGreaterThanOrEqual(0);
	});

	it("supports keep-alive: two requests on one connection, two flows", async () => {
		/** @type {Buffer[]} */
		const originSeen = [];
		const origin = await listenServer((sock) => {
			sock.on("data", (d) => {
				originSeen.push(/** @type {Buffer} */ (d));
				sock.write(ORIGIN_RESPONSE);
			});
		});
		const db = openDb(":memory:");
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

		const req1 = Buffer.from(
			`GET http://127.0.0.1:${origin.port}/one HTTP/1.1\r\nHost: h\r\n\r\n`,
			"latin1",
		);
		const req2 = Buffer.from(
			`GET http://127.0.0.1:${origin.port}/two HTTP/1.1\r\nHost: h\r\n\r\n`,
			"latin1",
		);
		client.write(req1);
		await waitFor(() => Buffer.concat(parts).length >= ORIGIN_RESPONSE.length);
		client.write(req2);
		await waitFor(
			() => Buffer.concat(parts).length >= ORIGIN_RESPONSE.length * 2,
		);
		await waitFor(() => listFlows(db).length === 2);

		expect(
			Buffer.concat(parts).equals(
				Buffer.concat([ORIGIN_RESPONSE, ORIGIN_RESPONSE]),
			),
		).toBe(true);
		const flows = listFlows(db);
		expect(flows[0]?.path).toBe("/two");
		expect(flows[1]?.path).toBe("/one");
	});

	it("forwards POST bodies intact per Content-Length", async () => {
		/** @type {Buffer[]} */
		const originSeen = [];
		const origin = await listenServer((sock) => {
			sock.on("data", (d) => {
				originSeen.push(/** @type {Buffer} */ (d));
				sock.write(ORIGIN_RESPONSE);
			});
		});
		const db = openDb(":memory:");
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

		const body = "hello world";
		const request = Buffer.from(
			`POST http://127.0.0.1:${origin.port}/submit HTTP/1.1\r\nHost: h\r\nContent-Length: ${body.length}\r\n\r\n${body}`,
			"latin1",
		);
		client.write(request);

		await waitFor(() => Buffer.concat(parts).includes(Buffer.from("hello")));
		await waitFor(() => listFlows(db).length === 1);

		const seen = Buffer.concat(originSeen).toString("latin1");
		expect(seen).toContain(`Content-Length: 11\r\n`);
		expect(seen.endsWith(body)).toBe(true);
		const flow = listFlows(db)[0];
		expect(
			Buffer.from(/** @type {Buffer} */ (flow.req_raw)).toString("latin1"),
		).toContain(body);
	});

	it("rejects requests without any target info with 400 and an error flow", async () => {
		const db = openDb(":memory:");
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
			Buffer.from("GET /no-host HTTP/1.1\r\nX-Nothing: 1\r\n\r\n", "latin1"),
		);
		await waitFor(() => Buffer.concat(parts).length > 0);

		expect(
			Buffer.concat(parts)
				.toString("latin1")
				.startsWith("HTTP/1.1 400 Bad Request"),
		).toBe(true);
		await waitFor(() => listFlows(db).length === 1);
		expect(listFlows(db)[0]?.state).toBe("error");
		expect(listFlows(db)[0]?.error).toBe("missing-target");
	});
});
