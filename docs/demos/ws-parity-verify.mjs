// WebSocket parity verification (Phase 5) — every WS surface, end to end,
// against a live in-process engine (the `bc serve` role) and a hand-rolled
// RFC 6455 echo origin. Re-runnable: a throw-away database and origin back
// the traffic, and the script prints a PASS/FAIL table.
//
// Steps: byte-exact passthrough → intercept edit reaches the origin → a
// dropped message never arrives → an in-scope rule rewrites frames →
// out-of-scope frames stay untouched → compressed mutation is refused →
// --ws-no-deflate strips the extension offer and makes frames mutable →
// the WS Repeater connects/sends/receives/closes from a recorded flow (with
// the scope + freeze guards) → snapshot v5 round-trip → MCP get_ws_messages.
//
// Usage: node docs/demos/ws-parity-verify.mjs

import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDeflateRaw, constants as zc } from "node:zlib";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../../engine/api/mcp_server.js";
import { InterceptQueue } from "../../engine/pipeline/intercept.js";
import { freezeEngine, thawEngine } from "../../engine/pipeline/kill.js";
import {
	exportProjectSnapshot,
	mergeProjectSnapshot,
} from "../../engine/project/snapshot.js";
import { startProxyListener } from "../../engine/proxy/listener.js";
import { encodeFrame, OPCODE_TEXT } from "../../engine/proxy/ws_codec.js";
import { parseFrames } from "../../engine/proxy/ws_history.js";
import {
	addRule,
	addScopeRule,
	getFlow,
	listFlows,
	listWsMessages,
	openDb,
} from "../../engine/store/repo.js";
import { WsRepeaterManager } from "../../engine/tools/ws_repeater/index.js";

/** @type {Array<[string, boolean, string]>} */
const results = [];
let pass = true;

/**
 * @param {string} name
 * @param {string} detail
 * @param {() => Promise<void> | void} run
 */
async function step(name, detail, run) {
	try {
		await run();
		results.push([name, true, detail]);
	} catch (err) {
		pass = false;
		results.push([
			name,
			false,
			err instanceof Error ? err.message : String(err),
		]);
	}
}

/**
 * @template T
 * @param {() => T | null | undefined | false | Promise<T | null | undefined | false>} fn
 * @param {{ timeout?: number, label?: string }} [opts]
 * @returns {Promise<T>}
 */
async function waitFor(fn, opts = {}) {
	const timeout = opts.timeout ?? 4000;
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
		await new Promise((r) => setTimeout(r, 10));
	}
	throw new Error(
		`waitFor timed out${opts.label === undefined ? "" : `: ${opts.label}`}${
			lastError === undefined ? "" : ` (${String(lastError)})`
		}`,
	);
}

/** @param {boolean} condition @param {string} message */
function assert(condition, message) {
	if (!condition) throw new Error(message);
}

// --- the echo origin (raw net, RFC 6455) ------------------------------------
// Computes a real Sec-WebSocket-Accept, echoes text frames back, optionally
// negotiates permessage-deflate, and records every frame it receives.
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/** @type {Array<{ sock: net.Socket, request: string, frames: import("../../engine/proxy/ws_history.js").WsFrame[], raw: Buffer, buffer: Buffer, upgraded: boolean }>} */
const connections = [];
const origin = net.createServer((sock) => {
	const conn = {
		sock,
		request: "",
		/** @type {import("../../engine/proxy/ws_history.js").WsFrame[]} */
		frames: [],
		raw: Buffer.alloc(0),
		buffer: Buffer.alloc(0),
		upgraded: false,
	};
	connections.push(conn);
	// a client or proxy that resets mid-frame must not crash the demo
	sock.on("error", () => {});
	let headBuf = Buffer.alloc(0);
	/** @param {Buffer} chunk */
	const consume = (chunk) => {
		conn.raw = Buffer.concat([conn.raw, chunk]);
		conn.buffer = Buffer.concat([conn.buffer, chunk]);
		const parsed = parseFrames(conn.buffer);
		if (parsed.error !== null) return;
		conn.frames.push(...parsed.frames);
		conn.buffer = Buffer.from(parsed.rest);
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
	};
	sock.on("data", (chunk) => {
		const data = /** @type {Buffer} */ (chunk);
		if (conn.upgraded) {
			consume(data);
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
		const offersDeflate = /sec-websocket-extensions:.*permessage-deflate/i.test(
			conn.request,
		);
		const ext = offersDeflate
			? "Sec-WebSocket-Extensions: permessage-deflate\r\n"
			: "";
		sock.write(
			Buffer.from(
				`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n${ext}\r\n`,
				"latin1",
			),
		);
		if (rest.length > 0) consume(Buffer.from(rest));
	});
});
await new Promise((resolve) =>
	origin.listen(0, "127.0.0.1", () => resolve(undefined)),
);
const originPort = /** @type {import("node:net").AddressInfo} */ (
	origin.address()
).port;

// --- the engine: proxy + project database -----------------------------------
const dir = mkdtempSync(join(tmpdir(), "bc-ws-verify-"));
const db = openDb(join(dir, "proxy.sqlite"));
addScopeRule(db, {
	kind: "include",
	hostRegex: "127\\.0\\.0\\.1",
	pathRegex: "^/chat$",
});
const intercept = new InterceptQueue();
const proxy = await startProxyListener({ port: 0, db, intercept });

/**
 * A client through the proxy: sends the upgrade with an absolute ws:// target
 * and collects the parsed reply frames.
 * @param {number} proxyPort
 * @param {{ path?: string, headers?: string }} [opts]
 */
async function connectPeer(proxyPort, opts = {}) {
	const sock = net.connect(proxyPort, "127.0.0.1");
	/** @type {import("../../engine/proxy/ws_history.js").WsFrame[]} */
	const frames = [];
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
			clearTimeout(timer);
			resolveHead(buf.subarray(0, end + 4).toString("latin1"));
			buf = buf.subarray(end + 4);
		}
		if (headerDone && buf.length > 0) {
			const parsed = parseFrames(buf);
			if (parsed.error === null) {
				frames.push(...parsed.frames);
				buf = Buffer.from(parsed.rest);
			}
		}
	});
	sock.write(
		Buffer.from(
			`GET ws://127.0.0.1:${originPort}${opts.path ?? "/chat"} HTTP/1.1\r\nHost: 127.0.0.1:${originPort}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n${opts.headers ?? ""}\r\n`,
			"latin1",
		),
	);
	const head = await headPromise;
	return {
		sock,
		head,
		frames,
		/** @param {Buffer} bytes */
		send(bytes) {
			sock.write(bytes);
		},
		close() {
			sock.destroy();
		},
	};
}

/** @param {string} text */
const clientFrame = (text) =>
	encodeFrame({
		opcode: OPCODE_TEXT,
		payload: Buffer.from(text, "utf8"),
		masked: true,
	});

/** The first ws_repeater flow's id. */
function repeaterFlow() {
	const flow = listFlows(db, { source: "ws_repeater" })[0];
	assert(flow !== undefined, "no ws_repeater flow recorded");
	return flow;
}

try {
	// 1 — the fast path is a byte-exact tunnel with frame history
	await step(
		"byte-exact passthrough + history",
		"origin saw the exact bytes",
		async () => {
			const client = await connectPeer(proxy.port);
			const sent = clientFrame("hello-direct");
			client.send(sent);
			const conn = await waitFor(
				() => connections.find((c) => c.frames.length > 0) ?? null,
				{ label: "origin frame" },
			);
			assert(conn.raw.equals(sent), "origin bytes differ from the sent frame");
			const flowId = await waitFor(() => listFlows(db)[0]?.id ?? null, {
				label: "flow row",
			});
			const rows = await waitFor(
				() =>
					listWsMessages(db, flowId).length >= 2
						? listWsMessages(db, flowId)
						: null,
				{ label: "history rows" },
			);
			assert(rows[0].direction === "client_to_server", "no client row");
			assert(rows[1].direction === "server_to_client", "no server row");
			client.close();
		},
	);

	// 2 — intercept: an edit reaches the origin re-encoded, a drop never does
	await step(
		"intercept edit + drop",
		"edited frame arrived, dropped one did not",
		async () => {
			intercept.setWsEnabled(true);
			const client = await connectPeer(proxy.port);
			const conn = connections.at(-1);
			client.send(clientFrame("before-edit"));
			const held = await waitFor(
				() => intercept.list().find((i) => i.kind === "ws_message") ?? null,
				{ label: "held ws message" },
			);
			intercept.forward(held.id, Buffer.from("edited!"));
			await waitFor(() => conn.frames.length === 1, {
				label: "edited arrival",
			});
			assert(conn.frames[0].payload.toString() === "edited!", "edit lost");
			const dropTarget = clientFrame("drop-me");
			client.send(dropTarget);
			const held2 = await waitFor(
				() => intercept.list().find((i) => i.kind === "ws_message") ?? null,
				{ label: "second hold" },
			);
			intercept.drop(held2.id);
			await new Promise((r) => setTimeout(r, 120));
			assert(conn.frames.length === 1, "the dropped frame arrived anyway");
			client.close();
			intercept.setWsEnabled(false);
		},
	);

	// 3 — in-scope WS rule rewrites the payload
	await step(
		"in-scope rule rewrite",
		"secret → REDACTED on the wire",
		async () => {
			addRule(db, {
				target: "ws_client_to_server",
				regex: "secret",
				replacement: "REDACTED",
			});
			const client = await connectPeer(proxy.port);
			const conn = connections.at(-1);
			client.send(clientFrame("secret-token"));
			await waitFor(() => conn.frames.length === 1, { label: "rewritten" });
			assert(
				conn.frames[0].payload.toString() === "REDACTED-token",
				`origin saw ${conn.frames[0].payload.toString()}`,
			);
			client.close();
		},
	);

	// 4 — out of scope: untouched bytes, still recorded
	await step(
		"out-of-scope untouched",
		"origin saw the original bytes",
		async () => {
			const client = await connectPeer(proxy.port, { path: "/other" });
			const conn = connections.at(-1);
			const sent = clientFrame("secret-token");
			client.send(sent);
			await waitFor(() => conn.frames.length === 1, { label: "passthrough" });
			assert(conn.raw.equals(sent), "out-of-scope bytes were touched");
			client.close();
		},
	);

	// 5 — compressed messages are never mutated
	await step(
		"compressed mutation refused",
		"original compressed bytes forwarded",
		async () => {
			intercept.setWsEnabled(true);
			const client = await connectPeer(proxy.port, {
				headers: "Sec-WebSocket-Extensions: permessage-deflate\r\n",
			});
			const conn = connections.at(-1);
			const deflater = createDeflateRaw({ flush: zc.Z_SYNC_FLUSH });
			/** @type {Buffer[]} */
			const out = [];
			deflater.on("data", (c) => out.push(/** @type {Buffer} */ (c)));
			const compressed = await new Promise((resolve) => {
				deflater.write(Buffer.from("compressed-secret", "utf8"), () => {
					const all = Buffer.concat(out);
					resolve(all.subarray(0, all.length - 4));
				});
			});
			client.send(
				encodeFrame({
					opcode: OPCODE_TEXT,
					payload: compressed,
					rsv1: true,
				}),
			);
			const held = await waitFor(
				() => intercept.list().find((i) => i.kind === "ws_message") ?? null,
				{ label: "compressed hold" },
			);
			intercept.forward(held.id, Buffer.from("MUTATED"));
			await waitFor(() => conn.frames.length === 1, { label: "forwarded" });
			assert(
				conn.frames[0].rsv1 === true &&
					conn.frames[0].payload.equals(compressed),
				"compressed bytes were mutated",
			);
			deflater.close();
			intercept.setWsEnabled(false);
		},
	);

	// 6 — --ws-no-deflate strips the offer, so frames stay mutable
	await step(
		"--ws-no-deflate strip",
		"origin saw no extension; the edit landed",
		async () => {
			const plainProxy = await startProxyListener({
				port: 0,
				db,
				intercept,
				wsNoDeflate: true,
			});
			try {
				intercept.setWsEnabled(true);
				const client = await connectPeer(plainProxy.port, {
					path: "/chat",
					headers: "Sec-WebSocket-Extensions: permessage-deflate\r\n",
				});
				const conn = connections.at(-1);
				assert(
					!conn.request.toLowerCase().includes("sec-websocket-extensions"),
					"the offer reached the origin",
				);
				client.send(clientFrame("plain-now"));
				const held = await waitFor(
					() => intercept.list().find((i) => i.kind === "ws_message") ?? null,
					{ label: "plain hold" },
				);
				intercept.forward(held.id, Buffer.from("edited-plain"));
				await waitFor(() => conn.frames.length === 1, { label: "edit landed" });
				assert(
					conn.frames[0].payload.toString() === "edited-plain",
					"the edit did not reach the origin",
				);
				client.close();
			} finally {
				intercept.setWsEnabled(false);
				await plainProxy.close();
			}
		},
	);

	// 7 — the WS Repeater: guards, connect, send, receive, close
	await step(
		"WS Repeater end to end",
		"flow 101, frames both ways, close complete",
		async () => {
			const manager = new WsRepeaterManager({ db });
			// guard: out of scope is refused before any socket exists
			const scoped = await manager
				.open({
					wsScheme: "ws",
					host: "127.0.0.1",
					port: originPort,
					path: "/nope",
				})
				.catch((err) => err);
			assert(
				scoped instanceof Error && scoped.name === "OutOfScopeError",
				"out-of-scope open was allowed",
			);
			// guard: a global freeze refuses the open
			freezeEngine(db, { level: "global" });
			const frozen = await manager
				.open({
					wsScheme: "ws",
					host: "127.0.0.1",
					port: originPort,
					path: "/chat",
				})
				.catch((err) => err);
			assert(
				frozen instanceof Error && frozen.name === "FrozenError",
				"frozen open was allowed",
			);
			thawEngine(db);
			// open from the recorded passthrough flow (History's "+ WS": the REST
			// route resolves the flow, the manager takes the resolved target)
			const recorded = listFlows(db).find(
				(f) => f.status === 101 && f.target === "/chat",
			);
			assert(recorded !== undefined, "no recorded /chat 101 flow");
			const session = await manager.open({
				wsScheme: "ws",
				host: recorded.host,
				port: recorded.port,
				path: recorded.target,
				reqHead: recorded.req_head,
			});
			const conn = connections.at(-1);
			assert(
				conn.request.includes("Sec-WebSocket-Version: 13"),
				"no version header",
			);
			assert(
				!conn.request.toLowerCase().includes("sec-websocket-extensions"),
				"the session offered extensions",
			);
			manager.send(session.id, {
				opcode: OPCODE_TEXT,
				payload: Buffer.from("via-repeater", "utf8"),
			});
			await waitFor(
				() => conn.frames.some((f) => f.payload.toString() === "via-repeater"),
				{ label: "repeater frame" },
			);
			await waitFor(
				() =>
					listWsMessages(db, session.flow_id).some(
						(r) =>
							r.direction === "server_to_client" &&
							r.payload?.toString() === "via-repeater",
					) ?? false,
				{ label: "echo recorded" },
			);
			manager.close(session.id, 1000);
			await waitFor(() => getFlow(db, session.flow_id)?.state === "complete", {
				label: "repeater flow complete",
			});
			const flow = repeaterFlow();
			assert(
				flow.scheme === "ws" && flow.status === 101,
				"flow metadata wrong",
			);
			assert(flow.source === "ws_repeater", "wrong source");
			await manager.closeAll();
		},
	);

	// 8 — snapshot v5 round-trips the WS evidence
	await step(
		"snapshot v5 round-trip",
		"ws_message columns survive export+merge",
		async () => {
			const snapPath = join(dir, "snapshot.sqlite");
			const stats = exportProjectSnapshot(db, join(dir, "blobs"), snapPath);
			assert(stats.flows > 0, "no flows exported");
			const live = openDb(":memory:");
			const merged = mergeProjectSnapshot(
				live,
				join(dir, "live-blobs"),
				snapPath,
			);
			assert((merged.ws_messages ?? 0) > 0, "no ws rows merged");
			const imported = /** @type {Record<string, unknown>[]} */ (
				live.prepare("SELECT * FROM ws_message LIMIT 1").all()
			);
			assert("disposition" in imported[0], "disposition missing");
			assert("via" in imported[0], "via missing");
			assert("original_payload" in imported[0], "original_payload missing");
			live.close();
		},
	);

	// 9 — MCP reads the same evidence, summarized and redacted
	await step(
		"MCP get_ws_messages",
		"bounded summaries, no payload bytes",
		async () => {
			const flow = repeaterFlow();
			const server = createMcpServer({ db, blobStore: null });
			const clientSide = new Client({ name: "ws-verify", version: "0.0.0" });
			const [clientT, serverT] = InMemoryTransport.createLinkedPair();
			await server.connect(serverT);
			await clientSide.connect(clientT);
			const res = await clientSide.callTool({
				name: "get_ws_messages",
				arguments: { flow_id: flow.id },
			});
			const rows = JSON.parse(
				/** @type {{ content: Array<{ text: string }> }} */ (res).content[0]
					.text,
			);
			assert(Array.isArray(rows) && rows.length > 0, "no summaries");
			const sent = rows.find((r) => r.direction === "client_to_server");
			assert(sent !== undefined && sent.size > 0, "no sent summary");
			assert("text_preview" in sent, "no text preview");
			const asText = JSON.stringify(rows);
			assert(!asText.includes("payload_b64"), "payload bytes leaked");
			await clientSide.close();
		},
	);
} finally {
	for (const conn of connections) conn.sock.destroy();
	intercept.setWsEnabled(false);
	await proxy.close();
	await new Promise((r) => setTimeout(r, 80));
	db.close();
	await new Promise((resolve) => origin.close(() => resolve(undefined)));
	rmSync(dir, { recursive: true, force: true });
}

// --- the table ---------------------------------------------------------------
const width = Math.max(...results.map(([name]) => name.length));
for (const [name, ok, detail] of results) {
	console.log(`${ok ? "PASS" : "FAIL"}  ${name.padEnd(width)}  ${detail}`);
}
console.log(pass ? "\nALL CHECKS PASSED" : "\nFAILURES PRESENT");
process.exit(pass ? 0 : 1);
