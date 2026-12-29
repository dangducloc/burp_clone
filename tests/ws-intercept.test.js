import { createHash } from "node:crypto";
import net from "node:net";
import { createDeflateRaw, constants as zc } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { generateApiAuth } from "../engine/api/auth.js";
import { createApiApp } from "../engine/api/rest.js";
import { InterceptQueue } from "../engine/pipeline/intercept.js";
import { startProxyListener } from "../engine/proxy/listener.js";
import {
	encodeFrame,
	OPCODE_PING,
	OPCODE_TEXT,
} from "../engine/proxy/ws_codec.js";
import { WS_COMPRESSED_MUTATION } from "../engine/proxy/ws_gate.js";
import { parseFrames } from "../engine/proxy/ws_history.js";
import {
	addRule,
	addScopeRule,
	addWsMessage,
	createFlow,
	finishFlow,
	getFlow,
	listFlows,
	listWsMessages,
	openDb,
} from "../engine/store/repo.js";
import { createApiTestApp } from "./helpers/api.js";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const DEFLATE_TAIL = Buffer.from([0x00, 0x00, 0xff, 0xff]);
const FIXED_MASK = () => Buffer.from([0x01, 0x02, 0x03, 0x04]);

/** @type {Array<() => Promise<void> | void>} */
const cleanups = [];
afterEach(async () => {
	for (const c of cleanups.reverse()) await c();
	cleanups.length = 0;
});

/**
 * Closes the proxy, lets socket-close writes flush while the db is still
 * open, then closes the db (the batch writer flushes on a 50ms timer).
 * @param {{ close: () => Promise<void> }} proxy
 * @param {import("better-sqlite3").Database} db
 */
async function closeProxyDb(proxy, db) {
	await proxy.close();
	await new Promise((r) => setTimeout(r, 80));
	db.close();
}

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
 * Minimal RFC 6455 origin over raw net sockets: computes a real
 * Sec-WebSocket-Accept, optionally negotiates permessage-deflate, and records
 * both the parsed frames and the raw bytes received after the 101.
 * @param {{ deflate?: boolean }} [opts]
 */
async function startWsOrigin(opts = {}) {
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
			conn.upgraded = true;
			const key = /sec-websocket-key:\s*(\S+)/i.exec(conn.request)?.[1] ?? "";
			const accept = createHash("sha1")
				.update(key + WS_GUID)
				.digest("base64");
			const offersDeflate =
				/sec-websocket-extensions:.*permessage-deflate/i.test(conn.request);
			const ext =
				opts.deflate === true && offersDeflate
					? "Sec-WebSocket-Extensions: permessage-deflate\r\n"
					: "";
			sock.write(
				Buffer.from(
					`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n${ext}\r\n`,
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
 * Client through the proxy: sends the upgrade with an absolute ws:// target,
 * resolves once the 101 head arrives, then collects parsed frames and raw post
 * head bytes.
 * @param {number} proxyPort
 * @param {number} originPort
 * @param {{ path?: string, headers?: string }} [opts]
 */
async function connectPeer(proxyPort, originPort, opts = {}) {
	const sock = net.connect(proxyPort, "127.0.0.1");
	/** @type {import("../engine/proxy/ws_history.js").WsFrame[]} */
	const frames = [];
	let raw = Buffer.alloc(0);
	let buf = Buffer.alloc(0);
	let headerDone = false;
	/** @type {(v: string) => void} */
	let resolveHead = () => {};
	/** @type {(e: Error) => void} */
	let rejectHead = () => {};
	const headPromise = new Promise((resolve, reject) => {
		resolveHead = resolve;
		rejectHead = reject;
	});
	const timer = setTimeout(
		() => rejectHead(new Error("timed out waiting for 101")),
		3000,
	);
	sock.on("error", (err) => {
		if (!headerDone) rejectHead(err);
	});
	sock.on("data", (chunk) => {
		buf = Buffer.concat([buf, /** @type {Buffer} */ (chunk)]);
		if (!headerDone) {
			const end = buf.indexOf("\r\n\r\n");
			if (end === -1) return;
			headerDone = true;
			const head = buf.subarray(0, end + 4).toString("latin1");
			buf = buf.subarray(end + 4);
			clearTimeout(timer);
			resolveHead(head);
		}
		if (headerDone && buf.length > 0) {
			raw = Buffer.concat([raw, buf]);
			const parsed = parseFrames(buf);
			if (parsed.error === null) {
				frames.push(...parsed.frames);
				buf = Buffer.from(parsed.rest);
			}
		}
	});
	sock.write(
		Buffer.from(
			`GET ws://127.0.0.1:${originPort}${opts.path ?? "/socket"} HTTP/1.1\r\nHost: 127.0.0.1:${originPort}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n${opts.headers ?? ""}\r\n`,
			"latin1",
		),
	);
	const head = await headPromise;
	cleanups.push(async () => {
		sock.destroy();
	});
	return {
		sock,
		head,
		frames,
		get raw() {
			return raw;
		},
		/** @param {Buffer} bytes */
		send(bytes) {
			sock.write(bytes);
		},
		close() {
			sock.destroy();
		},
	};
}

/**
 * @param {number} [queueTimeoutMs]
 */
async function setup(queueTimeoutMs) {
	const db = openDb(":memory:");
	const queue = new InterceptQueue(
		queueTimeoutMs === undefined ? {} : { timeoutMs: queueTimeoutMs },
	);
	const proxy = await startProxyListener({ port: 0, db, intercept: queue });
	cleanups.push(async () => {
		for (const item of queue.list()) queue.drop(item.id);
		queue.setWsEnabled(false);
		await closeProxyDb(proxy, db);
	});
	return { db, queue, proxy };
}

/** @param {string} text @param {number} [opcode] */
function clientFrame(text, opcode = OPCODE_TEXT) {
	return encodeFrame({
		opcode,
		payload: Buffer.from(text, "utf8"),
		masked: true,
		rng: FIXED_MASK,
	});
}

/** @param {string} text */
function serverFrame(text) {
	return encodeFrame({
		opcode: OPCODE_TEXT,
		payload: Buffer.from(text, "utf8"),
		masked: false,
	});
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {"client_to_server" | "server_to_client"} direction
 */
async function nextWsMessage(db, direction) {
	const message = await waitFor(
		() =>
			db
				.prepare(
					"SELECT * FROM ws_message WHERE direction = ? ORDER BY id DESC LIMIT 1",
				)
				.get(direction),
		{ label: `ws_message ${direction}` },
	);
	return /** @type {any} */ (message);
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {number} proxyPort
 * @param {number} originPort
 * @param {{ path?: string, headers?: string }} [opts]
 */
async function openTunnel(db, proxyPort, originPort, opts = {}) {
	const client = await connectPeer(proxyPort, originPort, opts);
	await waitFor(() => listFlows(db).length > 0, { label: "flow row" });
	return client;
}

describe("WS intercept through the proxy", () => {
	it("holds a client message and forwards the original wire bytes untouched", async () => {
		const origin = await startWsOrigin();
		const { db, queue, proxy } = await setup();
		queue.setWsEnabled(true);
		const client = await openTunnel(db, proxy.port, origin.port);
		const conn = origin.connections[0];
		const frame = clientFrame("hello");
		client.send(frame);

		const held = await waitFor(
			() => queue.list().find((i) => i.kind === "ws_message"),
			{ label: "held ws item" },
		);
		expect(held.meta).toMatchObject({
			direction: "client_to_server",
			opcode: 1,
			opcode_name: "text",
			size: 5,
			host: "127.0.0.1",
		});
		expect(conn.raw.length).toBe(0);
		queue.forward(held.id);

		await waitFor(() => conn.frames.length === 1, { label: "origin frame" });
		expect(conn.raw.equals(frame)).toBe(true);
		expect(conn.frames[0].payload.toString()).toBe("hello");
		const row = await nextWsMessage(db, "client_to_server");
		expect(row.disposition).toBe("forwarded");
		expect(row.via).toBeNull();
		expect(row.original_payload).toBeNull();
	});

	it("re-encodes edited messages: fresh client mask and unmasked server frames", async () => {
		const origin = await startWsOrigin();
		const { db, queue, proxy } = await setup();
		queue.setWsEnabled(true);
		const client = await openTunnel(db, proxy.port, origin.port);
		const conn = origin.connections[0];

		client.send(clientFrame("before"));
		const c2s = await waitFor(
			() =>
				queue
					.list()
					.find(
						(i) =>
							i.kind === "ws_message" &&
							i.meta.direction === "client_to_server",
					),
			{ label: "c2s hold" },
		);
		queue.forward(c2s.id, Buffer.from("after"));
		await waitFor(() => conn.frames.length === 1, { label: "edited c2s" });
		expect(conn.frames[0].payload.toString()).toBe("after");
		expect(conn.raw[1] & 0x80).toBe(0x80);
		expect(conn.raw.subarray(2, 6).equals(FIXED_MASK())).toBe(false);

		conn.sock.write(serverFrame("orig"));
		const s2c = await waitFor(
			() =>
				queue
					.list()
					.find(
						(i) =>
							i.kind === "ws_message" &&
							i.meta.direction === "server_to_client",
					),
			{ label: "s2c hold" },
		);
		queue.forward(s2c.id, Buffer.from("edited-server"));
		await waitFor(() => client.frames.length === 1, {
			label: "edited s2c",
		});
		expect(client.frames[0].payload.toString()).toBe("edited-server");
		expect(client.raw[1] & 0x80).toBe(0);

		const cRow = await waitFor(async () => {
			const rows = listWsMessages(db, listFlows(db)[0].id);
			return rows.length >= 2 ? rows : null;
		});
		const editedC = cRow.find((r) => r.direction === "client_to_server");
		const editedS = cRow.find((r) => r.direction === "server_to_client");
		expect(editedC).toMatchObject({
			disposition: "edited",
			via: "intercept",
			size: 5,
		});
		expect(editedC?.payload?.toString()).toBe("after");
		expect(editedC?.original_payload?.toString()).toBe("before");
		expect(editedS).toMatchObject({ disposition: "edited", via: "intercept" });
		expect(editedS?.original_payload?.toString()).toBe("orig");

		client.close();
		const flowId = listFlows(db)[0].id;
		await waitFor(() => getFlow(db, flowId)?.state === "complete", {
			label: "flow complete",
		});
		expect(getFlow(db, flowId)?.fidelity).toBe("reconstructed");
	});

	it("drops a message without writing bytes and keeps later messages", async () => {
		const origin = await startWsOrigin();
		const { db, queue, proxy } = await setup();
		queue.setWsEnabled(true);
		const client = await openTunnel(db, proxy.port, origin.port);
		const conn = origin.connections[0];

		client.send(clientFrame("drop-me"));
		const first = await waitFor(
			() => queue.list().find((i) => i.kind === "ws_message"),
			{ label: "first hold" },
		);
		queue.drop(first.id);
		await new Promise((r) => setTimeout(r, 80));
		expect(conn.frames.length).toBe(0);

		client.send(clientFrame("keep-me"));
		const second = await waitFor(
			() => queue.list().find((i) => i.kind === "ws_message"),
			{ label: "second hold" },
		);
		queue.forward(second.id);
		await waitFor(() => conn.frames.length === 1, { label: "kept frame" });
		expect(conn.frames[0].payload.toString()).toBe("keep-me");
		const rows = await waitFor(async () => {
			const list = listWsMessages(db, listFlows(db)[0].id);
			return list.length >= 2 ? list : null;
		});
		expect(rows[0]).toMatchObject({
			disposition: "dropped",
			via: "intercept",
		});
		expect(rows[0].original_payload?.toString()).toBe("drop-me");
		expect(rows[1]).toMatchObject({ disposition: "forwarded", via: null });
	});

	it("auto-forwards the original after the hold timeout", async () => {
		const origin = await startWsOrigin();
		const { queue, proxy, db } = await setup(60);
		queue.setWsEnabled(true);
		const client = await openTunnel(db, proxy.port, origin.port);
		const conn = origin.connections[0];
		const frame = clientFrame("timeout-original");
		client.send(frame);
		await waitFor(() => conn.frames.length === 1, { label: "auto-forward" });
		expect(conn.raw.equals(frame)).toBe(true);
		expect(conn.frames[0].payload.toString()).toBe("timeout-original");
		const row = await nextWsMessage(db, "client_to_server");
		expect(row.disposition).toBe("forwarded");
	});

	it("disabling WS intercept releases held originals", async () => {
		const origin = await startWsOrigin();
		const { db, queue, proxy } = await setup();
		queue.setWsEnabled(true);
		const client = await openTunnel(db, proxy.port, origin.port);
		const conn = origin.connections[0];
		const frame = clientFrame("released");
		client.send(frame);
		await waitFor(() => queue.list().length === 1, { label: "hold" });
		queue.setWsEnabled(false);
		await waitFor(() => conn.frames.length === 1, { label: "released" });
		expect(conn.raw.equals(frame)).toBe(true);
		expect(queue.list()).toEqual([]);
	});

	it("keeps directions independent while one side is held", async () => {
		const origin = await startWsOrigin();
		const { db, queue, proxy } = await setup();
		queue.setWsEnabled(true);
		const client = await openTunnel(db, proxy.port, origin.port);
		const conn = origin.connections[0];
		client.send(clientFrame("held-c2s"));
		const held = await waitFor(
			() => queue.list().find((i) => i.kind === "ws_message"),
			{ label: "c2s hold" },
		);
		conn.sock.write(serverFrame("free-s2c"));
		const replyHold = await waitFor(
			() =>
				queue
					.list()
					.find(
						(i) =>
							i.kind === "ws_message" &&
							i.meta.direction === "server_to_client",
					),
			{ label: "s2c hold" },
		);
		expect(client.frames.length).toBe(0);
		queue.forward(replyHold.id);
		await waitFor(() => client.frames.length === 1, { label: "s2c arrives" });
		expect(client.frames[0].payload.toString()).toBe("free-s2c");
		expect(conn.frames.length).toBe(0);
		queue.forward(held.id);
		await waitFor(() => conn.frames.length === 1, { label: "c2s arrives" });
		expect(conn.frames[0].payload.toString()).toBe("held-c2s");
	});

	it("does not stall one tunnel while another tunnel holds a message", async () => {
		const origin = await startWsOrigin();
		const { db, queue, proxy } = await setup();
		queue.setWsEnabled(true);
		const a = await openTunnel(db, proxy.port, origin.port);
		const connA = origin.connections[0];
		a.send(clientFrame("a1"));
		const holdA = await waitFor(
			() => queue.list().find((i) => i.kind === "ws_message"),
			{ label: "A hold" },
		);
		const b = await openTunnel(db, proxy.port, origin.port);
		const connB = origin.connections[1];
		b.send(clientFrame("b1"));
		const holdB = await waitFor(
			() =>
				queue
					.list()
					.find(
						(i) =>
							i.kind === "ws_message" &&
							i.id !== holdA.id &&
							queue.get(i.id)?.raw.toString() === "b1",
					),
			{ label: "B hold" },
		);
		queue.forward(holdB.id);
		await waitFor(() => connB.frames.length === 1, { label: "B forwarded" });
		expect(connB.frames[0].payload.toString()).toBe("b1");
		expect(connA.frames.length).toBe(0);
		queue.forward(holdA.id);
		await waitFor(() => connA.frames.length === 1, { label: "A forwarded" });
		expect(connA.frames[0].payload.toString()).toBe("a1");
	});

	it("records control frames without holding them", async () => {
		const origin = await startWsOrigin();
		const { db, queue, proxy } = await setup();
		queue.setWsEnabled(true);
		const client = await openTunnel(db, proxy.port, origin.port);
		const conn = origin.connections[0];
		const ping = encodeFrame({
			opcode: OPCODE_PING,
			payload: Buffer.from("p"),
			masked: true,
			rng: FIXED_MASK,
		});
		client.send(ping);
		await waitFor(() => conn.frames.length === 1, { label: "ping forwarded" });
		expect(conn.frames[0].opcode).toBe(OPCODE_PING);
		expect(queue.list()).toEqual([]);
		const row = await nextWsMessage(db, "client_to_server");
		expect(row.opcode).toBe(OPCODE_PING);
		expect(row.disposition).toBe("forwarded");
	});
});

describe("WS rules and deflate policy through the proxy", () => {
	it("rewrites in-scope payloads with WS rules and leaves out-of-scope untouched", async () => {
		const origin = await startWsOrigin();
		const db = openDb(":memory:");
		const proxy = await startProxyListener({ port: 0, db });
		cleanups.push(async () => {
			await closeProxyDb(proxy, db);
		});
		addScopeRule(db, {
			kind: "include",
			hostRegex: "127\\.0\\.0\\.1",
			pathRegex: "^/inscope$",
		});
		addRule(db, {
			target: "ws_client_to_server",
			regex: "secret",
			replacement: "REDACTED",
		});

		const inScope = await connectPeer(proxy.port, origin.port, {
			path: "/inscope",
		});
		const conn = origin.connections[0];
		inScope.send(clientFrame("secret-token"));
		await waitFor(() => conn.frames.length === 1, { label: "rule rewrite" });
		expect(conn.frames[0].payload.toString()).toBe("REDACTED-token");
		const flowId = await waitFor(() => {
			const flow = listFlows(db).find((f) => f.target === "/inscope");
			return flow?.id ?? null;
		});
		expect(getFlow(db, flowId)?.in_scope).toBe(1);
		const rewritten = await waitFor(async () => {
			const rows = listWsMessages(db, flowId);
			return rows.length > 0 ? rows : null;
		});
		expect(rewritten[0]).toMatchObject({
			disposition: "edited",
			via: "rule",
			size: 14,
		});
		expect(rewritten[0].original_payload?.toString()).toBe("secret-token");
		inScope.close();
		await waitFor(() => getFlow(db, flowId)?.state === "complete");
		expect(getFlow(db, flowId)?.fidelity).toBe("reconstructed");

		const out = await connectPeer(proxy.port, origin.port, {
			path: "/outscope",
		});
		const outConn = origin.connections[1];
		const raw = clientFrame("secret-token");
		out.send(raw);
		await waitFor(() => outConn.frames.length === 1, {
			label: "out-of-scope frame",
		});
		expect(outConn.raw.equals(raw)).toBe(true);
		const outFlowId = await waitFor(() => {
			const flow = listFlows(db).find((f) => f.target === "/outscope");
			return flow?.id ?? null;
		});
		const outRows = await waitFor(async () => {
			const rows = listWsMessages(db, outFlowId);
			return rows.length > 0 ? rows : null;
		});
		expect(outRows[0]).toMatchObject({ disposition: "forwarded", via: null });
	});

	it("refuses compressed mutation, forwards original bytes, and inflates for inspection", async () => {
		const origin = await startWsOrigin({ deflate: true });
		const { db, queue, proxy } = await setup();
		queue.setWsEnabled(true);
		const client = await openTunnel(db, proxy.port, origin.port, {
			headers: "Sec-WebSocket-Extensions: permessage-deflate\r\n",
		});
		const conn = origin.connections[0];
		const deflater = createDeflateRaw({ flush: zc.Z_SYNC_FLUSH });
		/** @type {Buffer[]} */
		const out = [];
		deflater.on("data", (c) => out.push(/** @type {Buffer} */ (c)));
		/** @param {string} text */
		const compress = (text) =>
			new Promise((resolve) => {
				const before = out.length;
				deflater.write(Buffer.from(text, "utf8"), () => {
					const all = Buffer.concat(out.slice(before));
					resolve(all.subarray(0, all.length - DEFLATE_TAIL.length));
				});
			});
		const firstPayload = await compress("hello ");
		const secondPayload = await compress("world");
		const frame1 = encodeFrame({
			opcode: OPCODE_TEXT,
			payload: firstPayload,
			rsv1: true,
		});
		const frame2 = encodeFrame({
			opcode: OPCODE_TEXT,
			payload: secondPayload,
			rsv1: true,
		});
		conn.sock.write(Buffer.concat([frame1, frame2]));
		await waitFor(() => client.frames.length === 2, {
			label: "compressed frames forwarded",
		});
		deflater.close();
		expect(queue.list()).toEqual([]);
		const rows = await waitFor(async () => {
			const flow = listFlows(db)[0];
			if (flow === undefined) return null;
			const list = listWsMessages(db, flow.id);
			return list.length >= 2 ? list : null;
		});
		expect(rows.map((r) => r.payload?.toString())).toEqual(["hello ", "world"]);
		expect(
			rows.every((r) => r.disposition === "forwarded" && r.via === null),
		).toBe(true);
		expect(
			rows.every((r) => String(r.note).includes(WS_COMPRESSED_MUTATION)),
		).toBe(true);
		// untouched compressed bytes reached the client byte-exact
		expect(
			client.frames.every((f, idx) =>
				f.payload.equals(idx === 0 ? firstPayload : secondPayload),
			),
		).toBe(true);
	});

	it("--ws-no-deflate strips the extension offer and marks the flow reconstructed", async () => {
		const origin = await startWsOrigin({ deflate: true });
		const db = openDb(":memory:");
		const proxy = await startProxyListener({
			port: 0,
			db,
			wsNoDeflate: true,
		});
		cleanups.push(async () => {
			await closeProxyDb(proxy, db);
		});
		const client = await connectPeer(proxy.port, origin.port, {
			headers: "Sec-WebSocket-Extensions: permessage-deflate\r\n",
		});
		const conn = origin.connections[0];
		expect(conn.request.toLowerCase()).not.toContain(
			"sec-websocket-extensions",
		);
		client.send(clientFrame("plain-now"));
		await waitFor(() => conn.frames.length === 1, { label: "plain frame" });
		expect(conn.frames[0].payload.toString()).toBe("plain-now");
		const flowId = await waitFor(() => listFlows(db)[0]?.id ?? null, {
			label: "flow row",
		});
		expect(getFlow(db, flowId)?.req_head?.toString("latin1")).toContain(
			"Sec-WebSocket-Extensions: permessage-deflate",
		);
		client.close();
		await waitFor(() => getFlow(db, flowId)?.state === "complete", {
			label: "flow done",
		});
		expect(getFlow(db, flowId)?.fidelity).toBe("reconstructed");
	});
});

describe("WS intercept REST surface", () => {
	it("lists, inspects and edits WS holds via the API; auth protects the toggle", async () => {
		const db = openDb(":memory:");
		const queue = new InterceptQueue();
		const app = createApiTestApp({ db, intercept: queue });
		cleanups.push(async () => {
			await app.close();
			db.close();
		});

		const off = await app.inject({
			method: "PUT",
			url: "/v1/intercept/ws/enabled",
			payload: { enabled: true },
		});
		expect(off.statusCode).toBe(200);
		expect(off.json()).toEqual({ ws_enabled: true });
		const listedMode = (
			await app.inject({ method: "GET", url: "/v1/intercept" })
		).json();
		expect(listedMode.ws_enabled).toBe(true);
		expect(listedMode.enabled).toBe(false);

		const payload = Buffer.from("hello", "utf8");
		const held = queue.hold(
			"ws_message",
			{
				flow_id: null,
				host: "127.0.0.1",
				target: "/socket",
				direction: "client_to_server",
				opcode: 1,
				opcode_name: "text",
				size: payload.length,
			},
			payload,
		);
		const listed = (
			await app.inject({ method: "GET", url: "/v1/intercept" })
		).json();
		expect(listed.items).toHaveLength(1);
		expect(listed.items[0]).toMatchObject({ kind: "ws_message", length: 5 });
		expect(listed.items[0].meta).toMatchObject({
			direction: "client_to_server",
			opcode_name: "text",
		});
		const detail = (
			await app.inject({
				method: "GET",
				url: `/v1/intercept/${held.id}`,
			})
		).json();
		expect(detail.item).toMatchObject({
			kind: "ws_message",
			opcode: 1,
			raw_b64: payload.toString("base64"),
		});
		// payload_b64 is forwarded verbatim for WS messages (no CRLF/HTTP fixup)
		const forwarded = await app.inject({
			method: "POST",
			url: `/v1/intercept/${held.id}/forward`,
			payload: { payload_b64: Buffer.from("edited").toString("base64") },
		});
		expect(forwarded.statusCode).toBe(200);
		await expect(held.settled).resolves.toEqual({
			action: "forward",
			raw: Buffer.from("edited"),
		});

		const second = queue.hold("ws_message", { opcode: 1 }, payload);
		const dropped = await app.inject({
			method: "POST",
			url: `/v1/intercept/${second.id}/drop`,
		});
		expect(dropped.statusCode).toBe(200);
		await expect(second.settled).resolves.toMatchObject({ action: "drop" });

		const bare = createApiApp({
			db,
			auth: generateApiAuth(),
			intercept: queue,
		});
		cleanups.push(async () => {
			await bare.close();
		});
		const unauth = await bare.inject({
			method: "PUT",
			url: "/v1/intercept/ws/enabled",
			payload: { enabled: true },
		});
		expect(unauth.statusCode).toBe(401);
	});

	it("exposes disposition, via and original payload on GET /v1/flows/:id/ws", async () => {
		const db = openDb(":memory:");
		const app = createApiTestApp({ db });
		cleanups.push(async () => {
			await app.close();
			db.close();
		});
		const flowId = createFlow(db, {
			source: "proxy",
			scheme: "ws",
			host: "127.0.0.1",
			port: 8080,
			method: "GET",
			target: "/socket",
			reqHead: Buffer.from("GET /socket HTTP/1.1\r\n\r\n"),
		});
		finishFlow(db, flowId, { state: "complete", status: 101 });
		addWsMessage(db, {
			flowId,
			direction: "client_to_server",
			opcode: 1,
			payload: Buffer.from("edited", "utf8"),
			size: 6,
			disposition: "edited",
			via: "intercept",
			originalPayload: Buffer.from("original", "utf8"),
		});
		const res = await app.inject({
			method: "GET",
			url: `/v1/flows/${flowId}/ws`,
		});
		expect(res.statusCode).toBe(200);
		expect(res.json().messages[0]).toMatchObject({
			disposition: "edited",
			via: "intercept",
			text: "edited",
			original_text: "original",
			original_payload_b64: Buffer.from("original").toString("base64"),
		});
	});
});
