import { mkdtempSync, rmSync } from "node:fs";
import http2 from "node:http2";
import https from "node:https";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";
import { afterEach, describe, expect, it } from "vitest";
import { startProxyListener } from "../engine/proxy/listener.js";
import { loadOrCreateCa } from "../engine/proxy/tls/ca.js";
import { LeafCertCache } from "../engine/proxy/tls/certs.js";
import { getFlowBody, listFlows, openDb } from "../engine/store/repo.js";

/** @type {string[]} */
const tempDirs = [];
/** @type {Array<() => Promise<void>>} */
const cleanups = [];

afterEach(async () => {
	for (const c of cleanups.reverse()) await c();
	cleanups.length = 0;
	for (const d of tempDirs) {
		rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
	tempDirs.length = 0;
});

/** @param {string} name */
function tempDir(name) {
	// the SNI leaf is generated from the CA, so both sides can share one
	const dir = mkdtempSync(join(tmpdir(), `bc-${name}-`));
	tempDirs.push(dir);
	return dir;
}

/** @param {() => boolean} check @param {number} [ms] */
async function waitFor(check, ms = 4000) {
	const start = Date.now();
	while (!check()) {
		if (Date.now() - start > ms) throw new Error("waitFor timeout");
		await new Promise((r) => setTimeout(r, 20));
	}
}

/**
 * A CONNECT tunnel through the proxy, then TLS with h2 inside it — exactly
 * what a browser does before it speaks HTTP/2 to a forward proxy.
 * @param {number} proxyPort
 * @param {number} originPort
 * @param {string} caPem
 * @returns {Promise<import("node:http2").ClientHttp2Session>}
 */
async function h2ClientThroughProxy(proxyPort, originPort, caPem) {
	const socket = net.connect(proxyPort, "127.0.0.1");
	await new Promise((r) => socket.once("connect", r));
	socket.write(
		`CONNECT localhost:${originPort} HTTP/1.1\r\nHost: localhost:${originPort}\r\n\r\n`,
	);
	const head = await new Promise((resolve) => {
		let buf = "";
		const onData = (/** @type {Buffer} */ chunk) => {
			buf += chunk.toString("latin1");
			if (buf.includes("\r\n\r\n")) {
				socket.off("data", onData);
				resolve(buf);
			}
		};
		socket.on("data", onData);
	});
	if (!head.startsWith("HTTP/1.1 200"))
		throw new Error(`CONNECT failed: ${head}`);

	const secure = tls.connect({
		socket,
		servername: "localhost",
		ALPNProtocols: ["h2"],
		ca: [caPem],
		checkServerIdentity: () => undefined,
	});
	await new Promise((r, j) => {
		secure.once("secureConnect", r);
		secure.once("error", j);
	});
	expect(secure.alpnProtocol).toBe("h2");
	socket.setTimeout(0);
	cleanups.push(
		() =>
			new Promise((resolve) => {
				secure.destroy();
				socket.destroy();
				resolve(undefined);
			}),
	);
	const session = http2.connect(`https://localhost:${originPort}`, {
		createConnection: () => /** @type {any} */ (secure),
	});
	cleanups.push(
		() =>
			new Promise((resolve) => {
				session.close();
				resolve(undefined);
			}),
	);
	await new Promise((r, j) => {
		session.once("connect", r);
		session.once("error", j);
	});
	return session;
}

/**
 * @param {import("node:http2").ClientHttp2Session} session
 * @param {string} path
 * @returns {Promise<{ status: number, body: string, headers: Record<string, unknown> }>}
 */
async function get(session, path) {
	const req = session.request({ ":method": "GET", ":path": path });
	/** @type {Record<string, unknown>} */
	let headers = {};
	let body = "";
	req.on("response", (h) => {
		headers = h;
	});
	req.on("data", (c) => {
		body += String(c);
	});
	await new Promise((r, j) => {
		req.once("end", r);
		req.once("error", j);
	});
	return { status: Number(headers[":status"] ?? 0), body, headers };
}

/**
 * @param {string} label
 * @param {(ctx: {
 *   port: number,
 *   leaf: { key: string, cert: string },
 *   ca: import("../engine/proxy/tls/ca.js").CaPair,
 *   db: import("better-sqlite3").Database,
 * }) => Promise<void>} withOrigin
 */
async function proxyWithOrigin(label, withOrigin) {
	const dir = tempDir(label);
	const ca = await loadOrCreateCa(dir);
	const leaves = new LeafCertCache(ca);
	const leaf = await leaves.forHost("localhost");
	const db = openDb(":memory:");
	const proxy = await startProxyListener({ port: 0, db, ca });
	cleanups.push(proxy.close);
	await withOrigin({ port: proxy.port, leaf, ca, db });
	return { db, proxy, ca };
}

describe("HTTP/2 (backlog, stage 1)", () => {
	it("bridges h2 client to an h2 origin and records a reconstructed flow", async () => {
		await proxyWithOrigin("h2", async (ctx) => {
			const origin = http2.createSecureServer({
				cert: ctx.leaf.cert,
				key: ctx.leaf.key,
			});
			origin.on("stream", (stream, headers) => {
				const answer = /** @type {import("node:http2").ServerHttp2Stream} */ (
					stream
				);
				answer.respond({ ":status": 200, "content-type": "text/plain" });
				answer.end(`h2 origin: ${headers[":path"]}`);
			});
			await new Promise((r) =>
				origin.listen(0, "127.0.0.1", () => r(undefined)),
			);
			cleanups.push(
				() =>
					new Promise((resolve) => {
						origin.close(() => resolve(undefined));
					}),
			);
			const originPort = /** @type {import("node:net").AddressInfo} */ (
				origin.address()
			).port;

			const session = await h2ClientThroughProxy(
				ctx.port,
				originPort,
				ctx.ca.certPem,
			);
			const res = await get(session, "/h2-hello");
			expect(res.status).toBe(200);
			expect(res.body).toBe("h2 origin: /h2-hello");

			// the flow row appears first; the response side lands with the
			// finished flow (batch writer), so wait for the status
			await waitFor(() => listFlows(ctx.db)[0]?.status === 200);
			const flow = listFlows(ctx.db)[0];
			expect(flow?.http_version).toBe("HTTP/2");
			// Node owns the framing: the row says so instead of pretending
			expect(flow?.fidelity).toBe("reconstructed");
			expect(flow?.method).toBe("GET");
			expect(flow?.target).toBe("/h2-hello");
			expect(flow?.host).toBe("localhost");
			expect(flow?.port).toBe(originPort);
			expect(flow?.status).toBe(200);
			expect(flow?.state).toBe("complete");
			// the request head is synthesized in HTTP/1.1 shape for the viewers
			const head = flow?.req_head.toString("latin1") ?? "";
			expect(head.startsWith("GET /h2-hello HTTP/2\r\n")).toBe(true);
			expect(head).toContain(`Host: localhost:${originPort}`);
			const body = getFlowBody(
				ctx.db,
				null,
				/** @type {number} */ (flow?.id),
				"res",
			);
			expect(body?.toString("utf8")).toBe("h2 origin: /h2-hello");
		});
	});

	it("translates for an HTTP/1.1-only origin instead of making the browser fall back", async () => {
		await proxyWithOrigin("h2-h1", async (ctx) => {
			const origin = https.createServer(
				{ cert: ctx.leaf.cert, key: ctx.leaf.key, ALPNProtocols: ["http/1.1"] },
				(_req, res) => {
					res.writeHead(200, { "content-type": "text/plain" });
					res.end("h1.1 origin says hi");
				},
			);
			await new Promise((r) =>
				origin.listen(0, "127.0.0.1", () => r(undefined)),
			);
			cleanups.push(
				() =>
					new Promise((resolve) => {
						origin.close(() => resolve(undefined));
					}),
			);
			const originPort = /** @type {import("node:net").AddressInfo} */ (
				origin.address()
			).port;

			const session = await h2ClientThroughProxy(
				ctx.port,
				originPort,
				ctx.ca.certPem,
			);
			const res = await get(session, "/legacy");
			// the client never has to know: it stays h2, the origin is h1.1
			expect(res.status).toBe(200);
			expect(res.body).toBe("h1.1 origin says hi");

			// the flow row appears first; the response side lands with the
			// finished flow (batch writer), so wait for the status (as in the
			// h2-origin test above) instead of racing the flush boundary
			await waitFor(() => listFlows(ctx.db)[0]?.status === 200);
			const flow = listFlows(ctx.db)[0];
			expect(flow?.http_version).toBe("HTTP/2");
			expect(flow?.status).toBe(200);
			expect(flow?.target).toBe("/legacy");
			expect(
				getFlowBody(
					ctx.db,
					null,
					/** @type {number} */ (flow?.id),
					"res",
				)?.toString("utf8"),
			).toBe("h1.1 origin says hi");
		});
	});

	it("still records an h2 POST body and sends it upstream", async () => {
		await proxyWithOrigin("h2-post", async (ctx) => {
			/** @type {string[]} */
			const seen = [];
			const origin = http2.createSecureServer({
				cert: ctx.leaf.cert,
				key: ctx.leaf.key,
			});
			origin.on("stream", (stream) => {
				const answer = /** @type {import("node:http2").ServerHttp2Stream} */ (
					stream
				);
				let body = "";
				answer.on("data", (c) => {
					body += String(c);
				});
				answer.on("end", () => {
					seen.push(body);
					answer.respond({ ":status": 201, "content-type": "text/plain" });
					answer.end(`got ${body.length} bytes`);
				});
			});
			await new Promise((r) =>
				origin.listen(0, "127.0.0.1", () => r(undefined)),
			);
			cleanups.push(
				() =>
					new Promise((resolve) => {
						origin.close(() => resolve(undefined));
					}),
			);
			const originPort = /** @type {import("node:net").AddressInfo} */ (
				origin.address()
			).port;

			const session = await h2ClientThroughProxy(
				ctx.port,
				originPort,
				ctx.ca.certPem,
			);
			const req = session.request({ ":method": "POST", ":path": "/submit" });
			let status = 0;
			let body = "";
			req.on("response", (h) => {
				status = Number(h[":status"]);
			});
			// the response body has to be read, or 'end' never fires
			req.on("data", (c) => {
				body += String(c);
			});
			const done = new Promise((r) => req.once("end", r));
			req.end("hello from h2");
			await done;
			expect(status).toBe(201);
			expect(body).toBe("got 13 bytes");
			expect(seen).toEqual(["hello from h2"]);

			await waitFor(() => listFlows(ctx.db).length === 1);
			const flow = listFlows(ctx.db)[0];
			expect(flow?.method).toBe("POST");
			expect(flow?.status).toBe(201);
			expect(
				getFlowBody(
					ctx.db,
					null,
					/** @type {number} */ (flow?.id),
					"req",
				)?.toString("utf8"),
			).toBe("hello from h2");
		});
	});
});
