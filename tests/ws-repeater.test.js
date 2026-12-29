// Stage 5.3 — WS Repeater: guarded operator-only WebSocket client.
// Covers the handshake (101 + Accept verification, non-101 refusal, header
// preservation/stripping), masked sends, recorded receives, ping/close, the
// guards (scope pre-socket, global freeze, network freeze + in-flight cut),
// shutdown, frame caps, and the REST surface.
import { createHash } from "node:crypto";
import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { generateApiAuth } from "../engine/api/auth.js";
import { createApiApp } from "../engine/api/rest.js";
import { cutInflight, freezeEngine } from "../engine/pipeline/kill.js";
import {
	InvalidRequestError,
	OutOfScopeError,
} from "../engine/pipeline/send_errors.js";
import {
	encodeFrame,
	OPCODE_CLOSE,
	OPCODE_PING,
	OPCODE_PONG,
	OPCODE_TEXT,
} from "../engine/proxy/ws_codec.js";
import { parseFrames } from "../engine/proxy/ws_history.js";
import { bus } from "../engine/store/bus.js";
import {
	addScopeRule,
	createFlow,
	finishFlow,
	getFlow,
	listFlows,
	listWsMessages,
	openDb,
	recordResponseHead,
} from "../engine/store/repo.js";
import { WsHandshakeError } from "../engine/tools/ws_repeater/index.js";
import { WsRepeaterManager } from "../engine/tools/ws_repeater/manager.js";
import { createApiTestApp } from "./helpers/api.js";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const RECORDED_KEY = "dGhlIHNhbXBsZSBub25jZQ==";

/** @type {Array<() => Promise<void> | void>} */
const cleanups = [];
afterEach(async () => {
	for (const c of cleanups.reverse()) await c();
	cleanups.length = 0;
});

/**
 * @template T
 * @param {() => T | null | undefined | false | Promise<T | null | undefined | false>} fn
 * @param {{ timeout?: number, interval?: number, label?: string }} [opts]
 * @returns {Promise<T>}
 */
async function waitFor(fn, opts = {}) {
	const timeout = opts.timeout ?? 4000;
	const interval = opts.interval ?? 10;
	const start = Date.now();
	/** @type {unknown} */
	let lastError;
	while (Date.now() - start < timeout) {
		try {
			const value = await fn();
			if (value) return /** @type {T} */ (value);
		} catch (err) {
			lastError = err;
		}
		await new Promise((r) => setTimeout(r, interval));
	}
	throw new Error(
		`waitFor timed out${opts.label === undefined ? "" : `: ${opts.label}`}${
			lastError === undefined ? "" : ` (${String(lastError)})`
		}`,
	);
}

/**
 * Minimal RFC 6455 origin: computes a real Sec-WebSocket-Accept, records the
 * handshake request, the raw post-101 bytes and parsed frames. `refuse`
 * answers with a plain HTTP status instead of upgrading; `echo` bounces text
 * frames back.
 * @param {{ refuse?: number, echo?: boolean }} [opts]
 */
async function startOrigin(opts = {}) {
	/** @type {Array<{ sock: net.Socket, request: string, upgraded: boolean, frames: import("../engine/proxy/ws_history.js").WsFrame[], raw: Buffer, buffer: Buffer, closed: boolean }>} */
	const connections = [];
	const server = net.createServer((sock) => {
		const conn = {
			sock,
			request: "",
			upgraded: false,
			/** @type {import("../engine/proxy/ws_history.js").WsFrame[]} */
			frames: [],
			raw: Buffer.alloc(0),
			buffer: Buffer.alloc(0),
			closed: false,
		};
		connections.push(conn);
		sock.on("close", () => {
			conn.closed = true;
		});
		let headBuf = Buffer.alloc(0);
		/** @param {Buffer} chunk */
		const consumeFrames = (chunk) => {
			conn.raw = Buffer.concat([conn.raw, chunk]);
			conn.buffer = Buffer.concat([conn.buffer, chunk]);
			const parsed = parseFrames(conn.buffer);
			if (parsed.error !== null) return;
			conn.frames.push(...parsed.frames);
			conn.buffer = Buffer.from(parsed.rest);
			if (opts.echo) {
				for (const frame of parsed.frames) {
					if (frame.opcode === OPCODE_TEXT) {
						sock.write(
							encodeFrame({
								opcode: OPCODE_TEXT,
								payload: frame.payload,
								masked: false,
							}),
						);
					}
				}
			}
		};
		sock.on("data", (chunk) => {
			const data = /** @type {Buffer} */ (chunk);
			if (conn.upgraded) {
				consumeFrames(data);
				return;
			}
			headBuf = Buffer.concat([headBuf, data]);
			const end = headBuf.indexOf("\r\n\r\n");
			if (end === -1) return;
			conn.request = headBuf.subarray(0, end + 4).toString("latin1");
			const rest = headBuf.subarray(end + 4);
			if (opts.refuse !== undefined) {
				sock.write(
					Buffer.from(
						`HTTP/1.1 ${opts.refuse} Refused\r\nContent-Length: 0\r\n\r\n`,
						"latin1",
					),
				);
				return;
			}
			conn.upgraded = true;
			const key = /sec-websocket-key:\s*(\S+)/i.exec(conn.request)?.[1] ?? "";
			const accept = createHash("sha1")
				.update(key + WS_GUID)
				.digest("base64");
			sock.write(
				Buffer.from(
					`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
					"latin1",
				),
			);
			if (rest.length > 0) consumeFrames(Buffer.from(rest));
		});
	});
	await new Promise((resolve) =>
		server.listen(0, "127.0.0.1", () => resolve(undefined)),
	);
	const port = /** @type {import("node:net").AddressInfo} */ (server.address())
		.port;
	cleanups.push(async () => {
		for (const conn of connections) conn.sock.destroy();
		await new Promise((resolve) => server.close(() => resolve(undefined)));
	});
	return { port, connections };
}

/**
 * A recorded, closed 101 flow whose handshake carries a Cookie and a deflate
 * offer — the "Send to WS Repeater" source.
 * @param {import("better-sqlite3").Database} db
 * @param {number} port
 */
function recordUpgradeFlow(db, port) {
	const flowId = createFlow(db, {
		source: "proxy",
		scheme: "ws",
		host: "127.0.0.1",
		port,
		method: "GET",
		target: "/chat",
		httpVersion: "HTTP/1.1",
		reqHead: Buffer.from(
			`GET /chat HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: ${RECORDED_KEY}\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Extensions: permessage-deflate\r\nCookie: sid=abc123\r\n\r\n`,
			"latin1",
		),
		inScope: true,
	});
	recordResponseHead(db, flowId, {
		status: 101,
		resHead: Buffer.from(
			"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n\r\n",
			"latin1",
		),
	});
	finishFlow(db, flowId, { state: "complete" });
	return flowId;
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {number} flowId
 * @param {"client_to_server" | "server_to_client"} direction
 */
function nextMessage(db, flowId, direction) {
	return waitFor(
		() => {
			const rows = listWsMessages(db, flowId);
			return rows.find((r) => r.direction === direction) ?? null;
		},
		{ label: `ws row ${direction}` },
	);
}

/** The one ws_repeater flow's id. @param {import("better-sqlite3").Database} db */
function repeaterFlowId(db) {
	const flow = listFlows(db, { source: "ws_repeater" })[0];
	if (flow === undefined) throw new Error("no ws_repeater flow");
	return flow.id;
}

describe("WS Repeater handshake", () => {
	it("upgrades, records the flow (source/scheme/101) and preserves identity headers", async () => {
		const origin = await startOrigin();
		const db = openDb(":memory:");
		cleanups.push(() => {
			db.close();
		});
		addScopeRule(db, { kind: "include", hostRegex: "127\\.0\\.0\\.1" });
		const recordedId = recordUpgradeFlow(db, origin.port);
		const manager = new WsRepeaterManager({ db });
		cleanups.push(() => manager.closeAll());

		// the REST route resolves the recorded flow; the manager test mirrors it
		const recorded = getFlow(db, recordedId);
		if (recorded === undefined) throw new Error("recorded flow missing");
		const session = await manager.open({
			wsScheme: "ws",
			host: recorded.host,
			port: recorded.port,
			path: recorded.target,
			reqHead: recorded.req_head,
		});
		const conn = origin.connections[0];
		expect(conn.request).toContain("GET /chat HTTP/1.1");
		expect(conn.request).toContain("Sec-WebSocket-Version: 13");
		expect(conn.request).toContain("Cookie: sid=abc123");
		// the key is regenerated, the deflate offer is stripped
		expect(conn.request).not.toContain(RECORDED_KEY);
		expect(conn.request.toLowerCase()).not.toContain(
			"sec-websocket-extensions",
		);

		expect(session.flow_id).not.toBe(recordedId);
		const flow = getFlow(db, session.flow_id);
		expect(flow).toMatchObject({
			source: "ws_repeater",
			scheme: "ws",
			status: 101,
			state: "pending",
			in_scope: 1,
			method: "GET",
			target: "/chat",
		});
		// the recorded handshake on the new flow is what actually went out
		expect(flow?.req_head.toString("latin1")).toContain("Cookie: sid=abc123");
		expect(flow?.res_head?.toString("latin1")).toContain("101");
		expect(manager.list()).toHaveLength(1);
	});

	it("refuses a non-101 upgrade as a typed handshake failure with the status", async () => {
		const origin = await startOrigin({ refuse: 400 });
		const db = openDb(":memory:");
		cleanups.push(() => {
			db.close();
		});
		addScopeRule(db, { kind: "include", hostRegex: "127\\.0\\.0\\.1" });
		const manager = new WsRepeaterManager({ db });
		cleanups.push(() => manager.closeAll());

		const err = await manager
			.open({
				wsScheme: "ws",
				host: "127.0.0.1",
				port: origin.port,
				path: "/x",
			})
			.catch((e) => e);
		expect(err).toBeInstanceOf(WsHandshakeError);
		expect(err.status).toBe(400);
		expect(err.code).toBe("ws-repeater-handshake-failed");
		const flow = getFlow(db, repeaterFlowId(db));
		expect(flow?.state).toBe("error");
		expect(flow?.status).toBe(400);
		expect(flow?.res_head?.toString("latin1")).toContain("HTTP/1.1 400");
		expect(manager.list()).toHaveLength(0);
	});
});

describe("WS Repeater frames", () => {
	it("sends masked frames the origin reads, records both directions in wire order", async () => {
		const origin = await startOrigin();
		const db = openDb(":memory:");
		cleanups.push(() => {
			db.close();
		});
		addScopeRule(db, { kind: "include", hostRegex: "127\\.0\\.0\\.1" });
		const manager = new WsRepeaterManager({ db });
		cleanups.push(() => manager.closeAll());

		const session = await manager.open({
			wsScheme: "ws",
			host: "127.0.0.1",
			port: origin.port,
			path: "/chat",
		});
		const conn = origin.connections[0];
		const flowId = session.flow_id;

		manager.send(session.id, {
			opcode: OPCODE_TEXT,
			payload: Buffer.from("hello", "utf8"),
		});
		await waitFor(() => conn.frames.length === 1, { label: "origin frame" });
		expect(conn.frames[0].payload.toString()).toBe("hello");
		// client frames are masked (RFC 6455) with a fresh mask per frame
		expect(conn.raw[1] & 0x80).toBe(0x80);
		manager.send(session.id, {
			opcode: OPCODE_TEXT,
			payload: Buffer.from("again", "utf8"),
		});
		await waitFor(() => conn.frames.length === 2, { label: "second frame" });
		const firstMask = conn.raw.subarray(2, 6);
		const secondOffset = conn.frames[0].totalLen;
		const secondMask = conn.raw.subarray(secondOffset + 2, secondOffset + 6);
		expect(firstMask.equals(secondMask)).toBe(false);

		const sent = await nextMessage(db, flowId, "client_to_server");
		expect(sent).toMatchObject({ opcode: OPCODE_TEXT, size: 5 });
		expect(sent.payload?.toString()).toBe("hello");

		conn.sock.write(
			encodeFrame({
				opcode: OPCODE_TEXT,
				payload: Buffer.from("push", "utf8"),
				masked: false,
			}),
		);
		const received = await waitFor(
			() => {
				const rows = listWsMessages(db, flowId);
				return (
					rows.find(
						(r) =>
							r.direction === "server_to_client" &&
							r.payload?.toString() === "push",
					) ?? null
				);
			},
			{ label: "push row" },
		);
		expect(received.disposition).toBe("forwarded");
		const rows = listWsMessages(db, flowId);
		expect(rows.map((r) => r.direction)).toEqual([
			"client_to_server",
			"client_to_server",
			"server_to_client",
		]);
	});

	it("answers server pings automatically and records both frames", async () => {
		const origin = await startOrigin();
		const db = openDb(":memory:");
		cleanups.push(() => {
			db.close();
		});
		addScopeRule(db, { kind: "include", hostRegex: "127\\.0\\.0\\.1" });
		const manager = new WsRepeaterManager({ db });
		cleanups.push(() => manager.closeAll());

		const session = await manager.open({
			wsScheme: "ws",
			host: "127.0.0.1",
			port: origin.port,
			path: "/chat",
		});
		const conn = origin.connections[0];
		conn.sock.write(
			encodeFrame({
				opcode: OPCODE_PING,
				payload: Buffer.from("probe", "utf8"),
				masked: false,
			}),
		);
		await waitFor(() => conn.frames.some((f) => f.opcode === OPCODE_PONG), {
			label: "automatic pong",
		});
		const pong = listWsMessages(db, session.flow_id).find(
			(r) => r.opcode === OPCODE_PONG,
		);
		expect(pong?.direction).toBe("client_to_server");
		expect(pong?.note).toBe("automatic pong");
		const ping = listWsMessages(db, session.flow_id).find(
			(r) => r.opcode === OPCODE_PING,
		);
		expect(ping?.direction).toBe("server_to_client");
	});

	it("runs the close handshake and finishes the flow complete", async () => {
		const origin = await startOrigin();
		const db = openDb(":memory:");
		cleanups.push(() => {
			db.close();
		});
		addScopeRule(db, { kind: "include", hostRegex: "127\\.0\\.0\\.1" });
		const manager = new WsRepeaterManager({ db });
		cleanups.push(() => manager.closeAll());

		const session = await manager.open({
			wsScheme: "ws",
			host: "127.0.0.1",
			port: origin.port,
			path: "/chat",
		});
		const conn = origin.connections[0];
		const closed = manager.close(session.id, 1000);
		expect(closed?.state).toBe("closing");
		await waitFor(() => conn.frames.some((f) => f.opcode === OPCODE_CLOSE), {
			label: "origin close frame",
		});
		// the origin answers the close by ending the socket
		conn.sock.end();
		await waitFor(() => getFlow(db, session.flow_id)?.state === "complete", {
			label: "flow complete",
		});
		expect(manager.list()).toHaveLength(0);
		expect(conn.frames.find((f) => f.opcode === OPCODE_CLOSE)).toBeDefined();
	});

	it("truncates oversized stored payloads with an honest note", async () => {
		const origin = await startOrigin();
		const db = openDb(":memory:");
		cleanups.push(() => {
			db.close();
		});
		addScopeRule(db, { kind: "include", hostRegex: "127\\.0\\.0\\.1" });
		const manager = new WsRepeaterManager({ db });
		cleanups.push(() => manager.closeAll());

		const session = await manager.open({
			wsScheme: "ws",
			host: "127.0.0.1",
			port: origin.port,
			path: "/chat",
		});
		const big = Buffer.alloc(2 * 1024 * 1024, 0x61);
		origin.connections[0].sock.write(
			encodeFrame({ opcode: OPCODE_TEXT, payload: big, masked: false }),
		);
		const row = await waitFor(
			() => {
				const found = listWsMessages(db, session.flow_id)[0];
				return found !== undefined ? found : null;
			},
			{ label: "big row", timeout: 8000 },
		);
		expect(row.size).toBe(2 * 1024 * 1024);
		expect(row.payload?.length).toBe(1024 * 1024);
		expect(row.note).toBe("truncated at 1048576 bytes");
	});

	it("refuses invalid opcodes through the manager", async () => {
		const origin = await startOrigin();
		const db = openDb(":memory:");
		cleanups.push(() => {
			db.close();
		});
		addScopeRule(db, { kind: "include", hostRegex: "127\\.0\\.0\\.1" });
		const manager = new WsRepeaterManager({ db });
		cleanups.push(() => manager.closeAll());
		const session = await manager.open({
			wsScheme: "ws",
			host: "127.0.0.1",
			port: origin.port,
			path: "/chat",
		});
		expect(() =>
			manager.send(session.id, { opcode: 15, payload: Buffer.alloc(0) }),
		).toThrow(InvalidRequestError);
	});
});

describe("WS Repeater guards (I-44)", () => {
	it("refuses out-of-scope targets before any socket exists", async () => {
		const origin = await startOrigin();
		const db = openDb(":memory:");
		cleanups.push(() => {
			db.close();
		});
		const manager = new WsRepeaterManager({ db });
		cleanups.push(() => manager.closeAll());

		const err = await manager
			.open({
				wsScheme: "ws",
				host: "127.0.0.1",
				port: origin.port,
				path: "/x",
			})
			.catch((e) => e);
		expect(err).toBeInstanceOf(OutOfScopeError);
		// the origin never saw a connection and no flow was spent
		await new Promise((r) => setTimeout(r, 60));
		expect(origin.connections).toHaveLength(0);
		expect(listFlows(db)).toHaveLength(0);
	});

	it("a global freeze refuses the open; a network freeze does not block operator traffic but cuts live sessions", async () => {
		const origin = await startOrigin({ echo: true });
		const db = openDb(":memory:");
		cleanups.push(() => {
			db.close();
		});
		addScopeRule(db, { kind: "include", hostRegex: "127\\.0\\.0\\.1" });
		const manager = new WsRepeaterManager({ db });
		cleanups.push(() => manager.closeAll());

		freezeEngine(db, { level: "global" });
		const frozen = await manager
			.open({
				wsScheme: "ws",
				host: "127.0.0.1",
				port: origin.port,
				path: "/x",
			})
			.catch((e) => e);
		expect(frozen).toBeInstanceOf(Error);
		expect(/** @type {Error} */ (frozen).name).toBe("FrozenError");
		expect(origin.connections).toHaveLength(0);

		// network freeze: automation stops, the operator's socket opens
		freezeEngine(db, { level: "network" });
		const session = await manager.open({
			wsScheme: "ws",
			host: "127.0.0.1",
			port: origin.port,
			path: "/chat",
		});
		manager.send(session.id, {
			opcode: OPCODE_TEXT,
			payload: Buffer.from("still-allowed", "utf8"),
		});
		const conn = origin.connections[0];
		await waitFor(() => conn.frames.length === 1, { label: "operator frame" });

		// ...but the session is cuttable: the freeze cut ends it aborted
		await cutInflight({ waitMs: 1000 });
		expect(getFlow(db, session.flow_id)?.state).toBe("aborted");
		await waitFor(() => conn.closed, { label: "socket cut" });
		expect(manager.list()).toHaveLength(0);
	});

	it("shutdown closes every socket and leaves the flows aborted", async () => {
		const origin = await startOrigin();
		const db = openDb(":memory:");
		cleanups.push(() => {
			db.close();
		});
		addScopeRule(db, { kind: "include", hostRegex: "127\\.0\\.0\\.1" });
		const manager = new WsRepeaterManager({ db });
		const a = await manager.open({
			wsScheme: "ws",
			host: "127.0.0.1",
			port: origin.port,
			path: "/a",
		});
		const b = await manager.open({
			wsScheme: "ws",
			host: "127.0.0.1",
			port: origin.port,
			path: "/b",
		});
		await manager.closeAll();
		expect(getFlow(db, a.flow_id)?.state).toBe("aborted");
		expect(getFlow(db, b.flow_id)?.state).toBe("aborted");
		await waitFor(() => origin.connections.every((c) => c.closed), {
			label: "origin sockets closed",
		});
		expect(manager.list()).toHaveLength(0);
	});
});

describe("WS Repeater REST surface", () => {
	it("opens from a recorded flow, sends, closes and lists via /v1/ws-repeater/*", async () => {
		const origin = await startOrigin();
		const db = openDb(":memory:");
		cleanups.push(() => {
			db.close();
		});
		addScopeRule(db, { kind: "include", hostRegex: "127\\.0\\.0\\.1" });
		const recordedId = recordUpgradeFlow(db, origin.port);
		const app = createApiTestApp({ db });
		cleanups.push(async () => {
			await app.close();
		});

		/** @type {Array<Record<string, unknown>>} */
		const events = [];
		const onEvent = (/** @type {Record<string, unknown>} */ payload) =>
			events.push(payload);
		bus.on("ws_repeater", onEvent);
		cleanups.push(() => {
			bus.off("ws_repeater", onEvent);
		});

		const opened = await app.inject({
			method: "POST",
			url: "/v1/ws-repeater/open",
			payload: { flow_id: recordedId },
		});
		expect(opened.statusCode).toBe(201);
		const session = opened.json().session;
		expect(session).toMatchObject({
			scheme: "ws",
			host: "127.0.0.1",
			port: origin.port,
			path: "/chat",
			state: "open",
		});
		expect(events[0]).toMatchObject({
			event: "open",
			flow_id: session.flow_id,
		});

		const listed = (
			await app.inject({ method: "GET", url: "/v1/ws-repeater/sessions" })
		).json();
		expect(listed.sessions).toHaveLength(1);
		expect(listed.sessions[0].id).toBe(session.id);

		const conn = origin.connections[0];
		const sent = await app.inject({
			method: "POST",
			url: `/v1/ws-repeater/sessions/${session.id}/send`,
			payload: {
				opcode: "text",
				payload_b64: Buffer.from("via-rest", "utf8").toString("base64"),
			},
		});
		expect(sent.statusCode).toBe(200);
		await waitFor(() => conn.frames.length === 1, { label: "rest frame" });
		expect(conn.frames[0].payload.toString()).toBe("via-rest");
		expect(sent.json().session.frames).toBe(1);

		// frames land on the flow for GET /v1/flows/:id/ws (metadata + payload)
		const wsRows = await app.inject({
			method: "GET",
			url: `/v1/flows/${session.flow_id}/ws`,
		});
		expect(wsRows.json().messages[0]).toMatchObject({
			direction: "client_to_server",
			opcode_name: "text",
			text: "via-rest",
			disposition: "forwarded",
		});

		const closed = await app.inject({
			method: "POST",
			url: `/v1/ws-repeater/sessions/${session.id}/close`,
			payload: { code: 1000 },
		});
		expect(closed.statusCode).toBe(200);
		expect(closed.json().session.state).toBe("closing");
		await waitFor(() => getFlow(db, session.flow_id)?.state === "complete", {
			label: "rest flow complete",
		});
		await waitFor(() => events.some((e) => e.event === "closed"), {
			label: "closed event",
		});
		const after = (
			await app.inject({ method: "GET", url: "/v1/ws-repeater/sessions" })
		).json();
		expect(after.sessions).toHaveLength(0);
	});

	it("maps errors: 404 unknown flow/session, 422 non-WS flow, 403 scope, 423 freeze, 400 bad input", async () => {
		const origin = await startOrigin();
		const db = openDb(":memory:");
		cleanups.push(() => {
			db.close();
		});
		const recordedId = recordUpgradeFlow(db, origin.port);
		// a plain HTTP flow (status 200) is not a WS Repeater source
		const httpFlow = createFlow(db, {
			source: "proxy",
			scheme: "http",
			host: "127.0.0.1",
			port: origin.port,
			method: "GET",
			target: "/plain",
			reqHead: Buffer.from("GET /plain HTTP/1.1\r\n\r\n"),
		});
		finishFlow(db, httpFlow, { state: "complete", status: 200 });
		const app = createApiTestApp({ db });
		cleanups.push(async () => {
			await app.close();
		});

		const unknownFlow = await app.inject({
			method: "POST",
			url: "/v1/ws-repeater/open",
			payload: { flow_id: 99999 },
		});
		expect(unknownFlow.statusCode).toBe(404);

		const notWs = await app.inject({
			method: "POST",
			url: "/v1/ws-repeater/open",
			payload: { flow_id: httpFlow },
		});
		expect(notWs.statusCode).toBe(422);
		expect(notWs.json().error).toBe("not-a-websocket-flow");

		const outOfScope = await app.inject({
			method: "POST",
			url: "/v1/ws-repeater/open",
			payload: { flow_id: recordedId },
		});
		expect(outOfScope.statusCode).toBe(403);
		expect(outOfScope.json().error).toBe("out-of-scope");

		freezeEngine(db, { level: "global" });
		addScopeRule(db, { kind: "include", hostRegex: "127\\.0\\.0\\.1" });
		const frozen = await app.inject({
			method: "POST",
			url: "/v1/ws-repeater/open",
			payload: { flow_id: recordedId },
		});
		expect(frozen.statusCode).toBe(423);

		const badBody = await app.inject({
			method: "POST",
			url: "/v1/ws-repeater/open",
			payload: { host: "127.0.0.1" },
		});
		expect(badBody.statusCode).toBe(400);

		const unknownSession = await app.inject({
			method: "POST",
			url: "/v1/ws-repeater/sessions/999/send",
			payload: { opcode: "text" },
		});
		expect(unknownSession.statusCode).toBe(404);

		const badOpcode = await app.inject({
			method: "POST",
			url: "/v1/ws-repeater/sessions/1/send",
			payload: { opcode: "frame" },
		});
		expect(badOpcode.statusCode).toBe(400);
	});

	it("keeps the session alive across a network freeze and answers 401 without bearer auth", async () => {
		const origin = await startOrigin();
		const db = openDb(":memory:");
		cleanups.push(() => {
			db.close();
		});
		addScopeRule(db, { kind: "include", hostRegex: "127\\.0\\.0\\.1" });
		freezeEngine(db, { level: "network" });
		const app = createApiTestApp({ db });
		cleanups.push(async () => {
			await app.close();
		});
		const opened = await app.inject({
			method: "POST",
			url: "/v1/ws-repeater/open",
			payload: {
				scheme: "ws",
				host: "127.0.0.1",
				port: origin.port,
				path: "/chat",
			},
		});
		expect(opened.statusCode).toBe(201);
		const session = opened.json().session;

		const bare = createApiApp({ db, auth: generateApiAuth() });
		cleanups.push(async () => {
			await bare.close();
		});
		const unauth = await bare.inject({
			method: "GET",
			url: "/v1/ws-repeater/sessions",
		});
		expect(unauth.statusCode).toBe(401);

		// wind the session down (and exercise the not-open refusals)
		const closed = await app.inject({
			method: "POST",
			url: `/v1/ws-repeater/sessions/${session.id}/close`,
			payload: {},
		});
		expect(closed.statusCode).toBe(200);
		// while the close handshake is under way, sends are refused 422
		const duringClose = await app.inject({
			method: "POST",
			url: `/v1/ws-repeater/sessions/${session.id}/send`,
			payload: { opcode: "text", payload_b64: "" },
		});
		expect(duringClose.statusCode).toBe(422);
		expect(duringClose.json().error).toBe("session-not-open");
		await waitFor(() => getFlow(db, session.flow_id)?.state === "complete", {
			label: "network-freeze session closed",
		});
		// once the session is gone, the id is simply unknown
		const afterClose = await app.inject({
			method: "POST",
			url: `/v1/ws-repeater/sessions/${session.id}/send`,
			payload: { opcode: "text", payload_b64: "" },
		});
		expect(afterClose.statusCode).toBe(404);
	});
});
