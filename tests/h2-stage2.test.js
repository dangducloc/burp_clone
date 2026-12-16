/**
 * HTTP/2 stage 2 (backlog): Match & Replace + Intercept on the reconstructed
 * message, upstream session pooling, and trailers — ADR-19.
 */
import { mkdtempSync, rmSync } from "node:fs";
import http2 from "node:http2";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";
import { afterEach, describe, expect, it } from "vitest";
import { HookRegistry } from "../engine/pipeline/hooks.js";
import { InterceptQueue } from "../engine/pipeline/intercept.js";
import { startProxyListener } from "../engine/proxy/listener.js";
import { loadOrCreateCa } from "../engine/proxy/tls/ca.js";
import { LeafCertCache } from "../engine/proxy/tls/certs.js";
import { bus } from "../engine/store/bus.js";
import {
	addRule,
	addScopeRule,
	getFlowBody,
	listFlows,
	listFlowTrailers,
	openDb,
} from "../engine/store/repo.js";

/** @type {string[]} */
const tempDirs = [];
/** @type {Array<() => Promise<void>>} */
const cleanups = [];

afterEach(async () => {
	for (const fn of [...cleanups].reverse()) {
		await fn();
	}
	cleanups.length = 0;
	for (const dir of tempDirs) {
		rmSync(dir, {
			recursive: true,
			force: true,
			maxRetries: 5,
			retryDelay: 50,
		});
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
 * @param {{ trailers?: Record<string, string>, waitForTrailers?: boolean, method?: string, body?: string }} [opts]
 * @returns {Promise<{ status: number, body: string, headers: Record<string, unknown>, trailers: Record<string, unknown>, rst: boolean }>}
 */
async function get(session, path, opts = {}) {
	const req = session.request(
		{ ":method": opts.method ?? "GET", ":path": path },
		opts.waitForTrailers ? { waitForTrailers: true } : undefined,
	);
	/** @type {Record<string, unknown>} */
	let headers = {};
	/** @type {Record<string, unknown>} */
	let trailers = {};
	let body = "";
	let rst = false;
	req.on("response", (h) => {
		headers = h;
	});
	req.on("trailers", (t) => {
		trailers = t;
	});
	req.on("data", (c) => {
		body += String(c);
	});
	if (opts.waitForTrailers) {
		req.once("wantTrailers", () => {
			req.sendTrailers(opts.trailers ?? {});
		});
		// a bodyless request is auto-ended by Node the moment request() runs —
		// END_STREAM goes out and no trailer window ever opens; only a request
		// with a body can carry trailers through
		if (opts.body !== undefined && opts.body.length > 0) {
			req.write(opts.body);
			req.end();
		}
	}
	await new Promise((r, j) => {
		req.once("close", () => {
			// a non-zero RST code means the stream was cancelled, not completed
			rst = !req.readableEnded || (req.rstCode ?? 0) !== 0;
			r(undefined);
		});
		req.once("error", j);
	});
	return {
		status: Number(headers[":status"] ?? 0),
		body,
		headers,
		trailers,
		rst,
	};
}

/**
 * Auto-forwards one kind of held message so tests can focus on the other.
 * @param {InterceptQueue} queue
 * @param {"request" | "response"} kind
 * @returns {() => void} stop function
 */
function autoForward(queue, kind) {
	const timer = setInterval(() => {
		for (const item of queue.list()) {
			if (item.kind === kind) queue.forward(item.id);
		}
	}, 20);
	return () => clearInterval(timer);
}

/**
 * @param {string} label
 * @param {(ctx: {
 *   port: number,
 *   leaf: { key: string, cert: string },
 *   ca: import("../engine/proxy/tls/ca.js").CaPair,
 *   db: import("better-sqlite3").Database,
 *   intercept: InterceptQueue | null,
 *   hooks: HookRegistry | null,
 * }) => Promise<void>} withOrigin
 * @param {{ intercept?: boolean, hooks?: boolean }} [opts]
 */
async function proxyWithOrigin(label, withOrigin, opts = {}) {
	const dir = tempDir(label);
	const ca = await loadOrCreateCa(dir);
	const leaves = new LeafCertCache(ca);
	const leaf = await leaves.forHost("localhost");
	const db = openDb(":memory:");
	const intercept = opts.intercept ? new InterceptQueue() : null;
	const hooks = opts.hooks === true ? new HookRegistry({ db }) : null;
	const proxy = await startProxyListener({
		port: 0,
		db,
		ca,
		...(intercept !== null ? { intercept } : {}),
		...(hooks !== null ? { hooks } : {}),
	});
	cleanups.push(proxy.close);
	await withOrigin({ port: proxy.port, leaf, ca, db, intercept, hooks });
	return { db, proxy, ca };
}

describe("HTTP/2 (backlog, stage 2)", () => {
	it("runs Match & Replace on h2 traffic: the origin sees the rewritten request, the browser the rewritten response", async () => {
		await proxyWithOrigin("h2-rules", async (ctx) => {
			addScopeRule(ctx.db, { kind: "include", hostRegex: ".*" });
			addRule(ctx.db, {
				target: "header",
				regex: "x-probe: .*",
				replacement: "x-probe: rewritten",
			});
			addRule(ctx.db, {
				target: "body",
				regex: "origin says",
				replacement: "RULES WERE HERE says",
			});
			/** @type {Record<string, unknown> | null} */
			let seenHeaders = null;
			const origin = http2.createSecureServer({
				cert: ctx.leaf.cert,
				key: ctx.leaf.key,
			});
			origin.on("stream", (stream, headers) => {
				const answer = /** @type {import("node:http2").ServerHttp2Stream} */ (
					stream
				);
				seenHeaders = { ...headers };
				answer.respond({ ":status": 200, "content-type": "text/plain" });
				answer.end("origin says hi");
			});
			await new Promise((r) =>
				origin.listen(0, "127.0.0.1", () => r(undefined)),
			);
			cleanups.push(
				() => new Promise((resolve) => origin.close(() => resolve(undefined))),
			);
			const originPort = /** @type {import("node:net").AddressInfo} */ (
				origin.address()
			).port;

			const session = await h2ClientThroughProxy(
				ctx.port,
				originPort,
				ctx.ca.certPem,
			);
			const req = session.request({
				":method": "GET",
				":path": "/gated",
				"x-probe": "original",
			});
			req.end();
			/** @type {Record<string, unknown>} */
			let resHeaders = {};
			let body = "";
			req.on("response", (h) => {
				resHeaders = h;
			});
			req.on("data", (c) => {
				body += String(c);
			});
			await new Promise((r, j) => {
				req.once("end", r);
				req.once("error", j);
			});

			// the origin saw the rewritten header (the reconstructed request is
			// what the rule engine rewrote)
			expect(/** @type {any} */ (seenHeaders)["x-probe"]).toBe("rewritten");
			// the browser saw the rewritten body
			expect(Number(resHeaders[":status"])).toBe(200);
			expect(body).toBe("RULES WERE HERE says hi");

			// the flow record keeps the original bytes (ADR-2: raw before parse)
			await waitFor(() => listFlows(ctx.db)[0]?.status === 200);
			const flow = listFlows(ctx.db)[0];
			const head = flow?.req_head.toString("latin1") ?? "";
			expect(head.includes("x-probe: original")).toBe(true);
			expect(
				getFlowBody(
					ctx.db,
					null,
					/** @type {number} */ (flow?.id),
					"res",
				)?.toString("utf8"),
			).toBe("origin says hi");
		});
	});

	it("leaves out-of-scope h2 traffic untouched by rules (ADR-9)", async () => {
		await proxyWithOrigin("h2-rules-oos", async (ctx) => {
			// no scope rules: everything is out of scope, rules must never run
			addRule(ctx.db, {
				target: "header",
				regex: "x-probe: .*",
				replacement: "x-probe: rewritten",
			});
			/** @type {Record<string, unknown> | null} */
			let seenHeaders = null;
			const origin = http2.createSecureServer({
				cert: ctx.leaf.cert,
				key: ctx.leaf.key,
			});
			origin.on("stream", (stream, headers) => {
				const answer = /** @type {import("node:http2").ServerHttp2Stream} */ (
					stream
				);
				seenHeaders = { ...headers };
				answer.respond({ ":status": 200, "content-type": "text/plain" });
				answer.end("plain");
			});
			await new Promise((r) =>
				origin.listen(0, "127.0.0.1", () => r(undefined)),
			);
			cleanups.push(
				() => new Promise((resolve) => origin.close(() => resolve(undefined))),
			);
			const originPort = /** @type {import("node:net").AddressInfo} */ (
				origin.address()
			).port;

			const session = await h2ClientThroughProxy(
				ctx.port,
				originPort,
				ctx.ca.certPem,
			);
			const req = session.request({
				":method": "GET",
				":path": "/oos",
				"x-probe": "original",
			});
			req.end();
			/** @type {Record<string, unknown>} */
			let oosHeaders = {};
			let oosBody = "";
			req.on("response", (h) => {
				oosHeaders = h;
			});
			req.on("data", (c) => {
				oosBody += String(c);
			});
			await new Promise((r, j) => {
				req.once("end", r);
				req.once("error", j);
			});
			expect(Number(oosHeaders[":status"])).toBe(200);
			expect(/** @type {any} */ (seenHeaders)["x-probe"]).toBe("original");
			expect(oosBody).toBe("plain");
			await waitFor(() => listFlows(ctx.db).length === 1);
			expect(listFlows(ctx.db)[0]?.in_scope).toBe(0);
		});
	});

	it("holds an h2 request in intercept, forwards edited bytes to the origin, and marks a drop aborted", async () => {
		await proxyWithOrigin(
			"h2-intercept",
			async (ctx) => {
				const queue = /** @type {InterceptQueue} */ (ctx.intercept);
				queue.setEnabled(true);
				// responses auto-forward: the test only arbitrates request holds
				const stopDrain = autoForward(queue, "response");
				cleanups.push(
					() =>
						new Promise((resolve) => {
							stopDrain();
							resolve(undefined);
						}),
				);
				/** @type {string | null} */
				let seenPath = null;
				/** @type {Record<string, unknown> | null} */
				let seenHeaders = null;
				const origin = http2.createSecureServer({
					cert: ctx.leaf.cert,
					key: ctx.leaf.key,
				});
				origin.on("stream", (stream, headers) => {
					const answer = /** @type {import("node:http2").ServerHttp2Stream} */ (
						stream
					);
					if (seenPath === null) {
						seenPath = String(headers[":path"]);
						seenHeaders = { ...headers };
						answer.respond({ ":status": 200, "content-type": "text/plain" });
						answer.end("ok");
						return;
					}
					// the drop test's request must never arrive
					answer.respond({ ":status": 500 });
					answer.end("should not happen");
				});
				await new Promise((r) =>
					origin.listen(0, "127.0.0.1", () => r(undefined)),
				);
				cleanups.push(
					() =>
						new Promise((resolve) => origin.close(() => resolve(undefined))),
				);
				const originPort = /** @type {import("node:net").AddressInfo} */ (
					origin.address()
				).port;

				const session = await h2ClientThroughProxy(
					ctx.port,
					originPort,
					ctx.ca.certPem,
				);

				// --- request hold + edit ---
				const first = get(session, "/hold-me");
				await waitFor(() => queue.list().length === 1);
				const held = queue.list()[0];
				expect(held?.meta.http).toBe("h2");
				expect(held?.meta.host).toBe("localhost");
				const raw = queue.get(/** @type {number} */ (held?.id))?.raw;
				expect(
					raw?.toString("latin1").startsWith("GET /hold-me HTTP/2\r\n"),
				).toBe(true);
				queue.forward(
					/** @type {number} */ (held?.id),
					Buffer.from(
						(raw ?? Buffer.alloc(0))
							.toString("latin1")
							.replace("/hold-me", "/edited-by-hand"),
						"latin1",
					),
				);
				const firstRes = await first;
				expect(firstRes.status).toBe(200);
				expect(seenPath).toBe("/edited-by-hand");
				expect(/** @type {any} */ (seenHeaders)["x-probe"]).toBeUndefined();

				// --- request drop: RST to the client, flow aborted, origin silent ---
				await waitFor(() => queue.list().length === 0);
				const second = get(session, "/drop-me");
				await waitFor(() => queue.list().length === 1);
				queue.drop(queue.list()[0]?.id ?? 0);
				const secondRes = await second;
				expect(secondRes.status).toBe(0);
				expect(secondRes.rst).toBe(true);
				await waitFor(() => {
					const row = listFlows(ctx.db).find((f) => f.target === "/drop-me");
					return (
						row?.state === "aborted" && row.error === "dropped-in-intercept"
					);
				});
				const dropped = listFlows(ctx.db).find((f) => f.target === "/drop-me");
				expect(dropped?.state).toBe("aborted");
				expect(dropped?.error).toBe("dropped-in-intercept");
				expect(seenPath).toBe("/edited-by-hand");
			},
			{ intercept: true },
		);
	});

	it("holds an h2 response in intercept and forwards edited bytes to the browser", async () => {
		await proxyWithOrigin(
			"h2-intercept-res",
			async (ctx) => {
				const queue = /** @type {InterceptQueue} */ (ctx.intercept);
				queue.setEnabled(true);
				// requests auto-forward: the test only arbitrates the response hold
				const stopDrain = autoForward(queue, "request");
				cleanups.push(
					() =>
						new Promise((resolve) => {
							stopDrain();
							resolve(undefined);
						}),
				);
				const origin = http2.createSecureServer({
					cert: ctx.leaf.cert,
					key: ctx.leaf.key,
				});
				origin.on("stream", (stream) => {
					const answer = /** @type {import("node:http2").ServerHttp2Stream} */ (
						stream
					);
					answer.respond({ ":status": 200, "content-type": "text/plain" });
					answer.end("from origin");
				});
				await new Promise((r) =>
					origin.listen(0, "127.0.0.1", () => r(undefined)),
				);
				cleanups.push(
					() =>
						new Promise((resolve) => origin.close(() => resolve(undefined))),
				);
				const originPort = /** @type {import("node:net").AddressInfo} */ (
					origin.address()
				).port;

				const session = await h2ClientThroughProxy(
					ctx.port,
					originPort,
					ctx.ca.certPem,
				);
				const pending = get(session, "/res-hold");
				await waitFor(() => queue.list().some((i) => i.kind === "response"));
				const held = queue.list().find((i) => i.kind === "response");
				expect(held?.meta.http).toBe("h2");
				expect(held?.meta.status).toBe(200);
				queue.forward(
					/** @type {number} */ (held?.id),
					Buffer.from(
						(
							queue.get(/** @type {number} */ (held?.id))?.raw ??
							Buffer.alloc(0)
						)
							.toString("latin1")
							.replace("from origin", "EDITED IN INTERCEPT"),
						"latin1",
					),
				);
				const res = await pending;
				expect(res.status).toBe(200);
				expect(res.body).toBe("EDITED IN INTERCEPT");
			},
			{ intercept: true },
		);
	});

	it("pools the upstream h2 session across requests and reconnects after a GOAWAY", async () => {
		await proxyWithOrigin("h2-pool", async (ctx) => {
			let originSessions = 0;
			/** @type {import("node:http2").ServerHttp2Session[]} */
			const serverSessions = [];
			const origin = http2.createSecureServer({
				cert: ctx.leaf.cert,
				key: ctx.leaf.key,
			});
			origin.on("session", (s) => {
				originSessions += 1;
				serverSessions.push(s);
			});
			origin.on("stream", (stream, headers) => {
				const answer = /** @type {import("node:http2").ServerHttp2Stream} */ (
					stream
				);
				answer.respond({ ":status": 200, "content-type": "text/plain" });
				answer.end(`pool: ${headers[":path"]}`);
			});
			await new Promise((r) =>
				origin.listen(0, "127.0.0.1", () => r(undefined)),
			);
			cleanups.push(
				() => new Promise((resolve) => origin.close(() => resolve(undefined))),
			);
			const originPort = /** @type {import("node:net").AddressInfo} */ (
				origin.address()
			).port;

			const session = await h2ClientThroughProxy(
				ctx.port,
				originPort,
				ctx.ca.certPem,
			);

			// three sequential requests ride one negotiated upstream session
			const r1 = await get(session, "/one");
			const r2 = await get(session, "/two");
			const r3 = await get(session, "/three");
			expect(r1.body).toBe("pool: /one");
			expect(r2.body).toBe("pool: /two");
			expect(r3.body).toBe("pool: /three");
			await waitFor(() => listFlows(ctx.db).length === 3);
			expect(originSessions).toBe(1);

			// the origin GOAWAYs: the pool must evict and the next request pays
			// a new handshake instead of dying
			serverSessions[0]?.close();
			const r4 = await get(session, "/four");
			expect(r4.body).toBe("pool: /four");
			await waitFor(() => listFlows(ctx.db).length === 4);
			expect(listFlows(ctx.db)[3]?.state).toBe("complete");
			expect(originSessions).toBe(2);
		});
	});

	it("records both trailer blocks and forwards response trailers to the h2 client", async () => {
		await proxyWithOrigin("h2-trailers", async (ctx) => {
			/** @type {Record<string, unknown> | null} */
			let originSawTrailers = null;
			const origin = http2.createSecureServer({
				cert: ctx.leaf.cert,
				key: ctx.leaf.key,
			});
			origin.on("stream", (stream) => {
				const answer = /** @type {import("node:http2").ServerHttp2Stream} */ (
					stream
				);
				answer.on("trailers", (t) => {
					originSawTrailers = { ...t };
				});
				answer.on("wantTrailers", () => {
					answer.sendTrailers({ "x-checksum": "abc123" });
				});
				answer.respond(
					{ ":status": 200, "content-type": "text/plain" },
					{ waitForTrailers: true },
				);
				answer.end("trailer body");
			});
			await new Promise((r) =>
				origin.listen(0, "127.0.0.1", () => r(undefined)),
			);
			cleanups.push(
				() => new Promise((resolve) => origin.close(() => resolve(undefined))),
			);
			const originPort = /** @type {import("node:net").AddressInfo} */ (
				origin.address()
			).port;

			const session = await h2ClientThroughProxy(
				ctx.port,
				originPort,
				ctx.ca.certPem,
			);
			// the client sends a POST with a body and request trailers; the
			// bridge forwards both upstream (a bodyless request cannot carry
			// trailers — Node auto-ends it before a trailer window opens)
			const res = await get(session, "/trailered", {
				method: "POST",
				body: "trailered payload",
				waitForTrailers: true,
				trailers: { "x-client-trailer": "from-browser" },
			});
			expect(res.status).toBe(200);
			expect(res.body).toBe("trailer body");
			// the browser received the origin's response trailers through the MITM
			expect(res.trailers["x-checksum"]).toBe("abc123");
			// the origin received the client's request trailers through the MITM
			expect(/** @type {any} */ (originSawTrailers)?.["x-client-trailer"]).toBe(
				"from-browser",
			);

			await waitFor(() => listFlows(ctx.db).length === 1);
			const flowId = /** @type {number} */ (listFlows(ctx.db)[0]?.id);
			await waitFor(() => listFlowTrailers(ctx.db, flowId).length === 2);
			const rows = listFlowTrailers(ctx.db, flowId);
			const requestRow = rows.find((r) => r.direction === "request");
			const responseRow = rows.find((r) => r.direction === "response");
			expect(requestRow?.name).toBe("x-client-trailer");
			expect(requestRow?.value).toBe("from-browser");
			expect(responseRow?.name).toBe("x-checksum");
			expect(responseRow?.value).toBe("abc123");
		});
	});

	it("dispatches request and response hooks on the h2 production path", async () => {
		await proxyWithOrigin(
			"h2-hooks",
			async (ctx) => {
				/** @type {Array<Record<string, any>>} */
				const seen = [];
				/** @param {Record<string, any>} payload */
				const listener = (payload) => seen.push(payload);
				bus.on("hook", listener);
				cleanups.push(async () => {
					bus.off("hook", listener);
				});
				ctx.hooks?.add({
					name: "request-watch",
					event: "on_request",
					url: "http://127.0.0.1:9/hook",
				});
				ctx.hooks?.add({
					name: "response-watch",
					event: "on_response",
					url: "http://127.0.0.1:9/hook",
				});
				const origin = http2.createSecureServer({
					cert: ctx.leaf.cert,
					key: ctx.leaf.key,
				});
				origin.on("stream", (stream) => {
					const answer = /** @type {import("node:http2").ServerHttp2Stream} */ (
						stream
					);
					answer.respond({ ":status": 200, "content-type": "text/plain" });
					answer.end("hooked");
				});
				await new Promise((r) =>
					origin.listen(0, "127.0.0.1", () => r(undefined)),
				);
				cleanups.push(
					() =>
						new Promise((resolve) => origin.close(() => resolve(undefined))),
				);
				const originPort = /** @type {import("node:net").AddressInfo} */ (
					origin.address()
				).port;
				const session = await h2ClientThroughProxy(
					ctx.port,
					originPort,
					ctx.ca.certPem,
				);
				const res = await get(session, "/hooked");
				expect(res.status).toBe(200);
				await waitFor(() => seen.length === 2);
				expect(seen.map((event) => event.event)).toEqual([
					"on_request",
					"on_response",
				]);
				expect(seen[0].exchange_id).toBe(seen[1].exchange_id);
			},
			{ hooks: true },
		);
	});
});
