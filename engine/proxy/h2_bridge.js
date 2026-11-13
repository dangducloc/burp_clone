/**
 * HTTP/2 through the MITM (backlog: HTTP/2, stage 1).
 *
 * The client-facing TLS socket arrives here *after* ALPN, so this module never
 * touches TLS: it takes a socket whose protocol is h2 and gives it to Node's
 * `http2.Server` (the documented pattern for terminating TLS elsewhere), then
 * bridges every stream to the origin — as h2 when the origin speaks h2, and as
 * HTTP/1.1 when it does not (translated, because the browser will not fall
 * back once it holds an h2 session with us).
 *
 * **Why Node's stack and not a hand-written one** (ADR-19): honoring ADR-2's
 * "raw bytes are the truth" would mean a hand-written frame parser *and* HPACK
 * (including the canonical Huffman tables) before a single flow could be
 * recorded. That is a parser project on the scale of the HTTP/1.x one, and a
 * subtly wrong HPACK decoder corrupts every header it touches. So h2 flows are
 * recorded as **decoded** messages and marked `fidelity = reconstructed` — the
 * label the schema already carries for exactly this — while the HTTP/1.x path
 * keeps its byte-exact contract. What is stored is honest and useful: the
 * request line, the headers, the body bytes and the status.
 *
 * Stage-1 limits, stated rather than implied: Match & Replace and Intercept do
 * not run on h2 traffic (they rewrite HTTP/1.x bytes, and rewriting an h2
 * stream means re-encoding header blocks), and the upstream connection is one
 * per request — the same shape the HTTP/1.x path uses today.
 */

import http2 from "node:http2";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { matchScope } from "../pipeline/scope.js";
import { decodeText, storeBody } from "../store/blobs.js";
import { emitFlowEvent } from "../store/bus.js";
import {
	createFlow,
	finishFlow,
	listScopeRules,
	recordFlowText,
} from "../store/repo.js";

/** Headers that never survive an h2 → HTTP/1.1 translation. */
const HOP_BY_HOP = new Set([
	"connection",
	"keep-alive",
	"proxy-connection",
	"transfer-encoding",
	"upgrade",
	"te",
	"trailer",
	"proxy-authenticate",
	"proxy-authorization",
]);

/**
 * @typedef {Object} H2Context
 * @property {string} host
 * @property {number} port
 * @property {import("./listener.js").TlsInfo | null} [tlsInfo]
 */

/**
 * @param {object} opts
 * @param {import("better-sqlite3").Database} opts.db
 * @param {import("../store/blobs.js").BlobStore | null} opts.blobStore
 * @param {import("../store/batch_writer.js").BatchWriter} opts.writer
 * @param {number} opts.maxBodyBytes
 * @returns {{ attach(socket: tls.TLSSocket, context: H2Context): void, close(): void, connections(): number }}
 */
export function createH2Bridge(opts) {
	const maxBodyBytes = opts.maxBodyBytes;
	/** @type {Map<number, H2Context>} */
	const contexts = new Map();
	/** @type {Set<import("node:http2").ServerHttp2Session>} */
	const sessions = new Set();
	/** @type {Set<import("node:net").Socket>} */
	const loops = new Set();

	const server = http2.createServer({
		settings: { enablePush: false, maxConcurrentStreams: 128 },
	});
	/**
	 * Node's HTTP/2 server takes a socket handed to it only when that socket is
	 * *plain*: a server-side `tls.TLSSocket` we built ourselves (the CONNECT
	 * pattern) produces a session that then goes silent — tried directly and
	 * through a `Duplex` shim, same result. So the TLS socket is piped to a
	 * loopback TCP connection and the h2 server gets that. The context is
	 * keyed by the loop connection's source port, which is what the server
	 * side sees as `remotePort`.
	 */
	const relay = net.createServer((socket) => {
		server.emit("connection", socket);
	});
	let relayPort = 0;
	/** @type {Promise<number> | null} */
	let relayReady = null;
	/** @returns {Promise<number>} */
	const ensureRelay = () => {
		if (relayReady !== null) return relayReady;
		relayReady = new Promise((resolve, reject) => {
			relay.once("error", reject);
			relay.listen(0, "127.0.0.1", () => {
				const address = relay.address();
				relayPort =
					typeof address === "object" && address !== null ? address.port : 0;
				resolve(relayPort);
			});
		});
		return relayReady;
	};
	server.on("session", (session) => {
		sessions.add(session);
		session.on("close", () => sessions.delete(session));
		// a browser that goes away mid-session is normal, not an error to report
		session.on("error", () => undefined);
	});
	server.on("stream", (stream, headers) => {
		const serverStream = /** @type {import("node:http2").ServerHttp2Stream} */ (
			stream
		);
		const peerPort = /** @type {import("node:net").Socket} */ (
			serverStream.session?.socket
		)?.remotePort;
		const context = peerPort === undefined ? undefined : contexts.get(peerPort);
		if (context === undefined) {
			serverStream.respond({ ":status": 500 });
			serverStream.end("no target");
			return;
		}
		void forward(serverStream, headers, context);
	});

	/**
	 * @param {Record<string, unknown>} headers
	 * @param {string} name
	 * @returns {string | null}
	 */
	function headerOf(headers, name) {
		const lower = name.toLowerCase();
		for (const [key, value] of Object.entries(headers)) {
			if (key.toLowerCase() === lower) {
				return Array.isArray(value) ? value.join(", ") : String(value);
			}
		}
		return null;
	}

	/**
	 * The request line and headers as an HTTP/1.1-shaped head — what History,
	 * search and the viewers speak. `:authority` becomes Host.
	 * @param {string} method
	 * @param {string} target
	 * @param {Record<string, unknown>} headers
	 * @returns {Buffer}
	 */
	function requestHead(method, target, headers) {
		/** @type {string[]} */
		const lines = [`${method} ${target} HTTP/2`];
		for (const [name, value] of Object.entries(headers)) {
			if (name.startsWith(":")) continue;
			if (Array.isArray(value)) {
				for (const item of value) lines.push(`${name}: ${String(item)}`);
			} else if (value !== undefined) {
				lines.push(`${name}: ${String(value)}`);
			}
		}
		const authority = headers[":authority"];
		if (authority !== undefined)
			lines.splice(1, 0, `Host: ${String(authority)}`);
		return Buffer.from(`${lines.join("\r\n")}\r\n\r\n`, "latin1");
	}

	/**
	 * @param {number} status
	 * @param {Record<string, unknown>} headers
	 * @returns {Buffer}
	 */
	function responseHead(status, headers) {
		/** @type {string[]} */
		const lines = [`HTTP/2 ${status}`];
		for (const [name, value] of Object.entries(headers)) {
			if (name.startsWith(":")) continue;
			if (Array.isArray(value)) {
				for (const item of value) lines.push(`${name}: ${String(item)}`);
			} else if (value !== undefined) {
				lines.push(`${name}: ${String(value)}`);
			}
		}
		return Buffer.from(`${lines.join("\r\n")}\r\n\r\n`, "latin1");
	}

	/**
	 * @param {Record<string, unknown>} headers
	 * @returns {Record<string, string>}
	 */
	function toH1Headers(headers) {
		/** @type {Record<string, string>} */
		const out = {};
		for (const [name, value] of Object.entries(headers)) {
			if (name.startsWith(":")) continue;
			if (HOP_BY_HOP.has(name.toLowerCase())) continue;
			out[name] = Array.isArray(value) ? value.join(", ") : String(value);
		}
		return out;
	}

	/**
	 * @param {Record<string, unknown>} headers
	 * @returns {Record<string, string | string[]>}
	 */
	function toH2Headers(headers) {
		/** @type {Record<string, string | string[]>} */
		const out = {};
		for (const [name, value] of Object.entries(headers)) {
			if (name.startsWith(":")) continue;
			if (HOP_BY_HOP.has(name.toLowerCase())) continue;
			if (value === undefined) continue;
			out[name.toLowerCase()] = Array.isArray(value)
				? /** @type {string[]} */ (value).map(String)
				: String(value);
		}
		return out;
	}

	/**
	 * One upstream TLS connection offering both protocols, so the origin's ALPN
	 * answer decides how the request is made — no probe, no cache, and the
	 * HTTP/1.1 fallback costs nothing but the translation.
	 * @param {H2Context} context
	 * @returns {Promise<tls.TLSSocket>}
	 */
	function connectUpstream(context) {
		return new Promise((resolve, reject) => {
			const socket = tls.connect({
				host: context.host,
				port: context.port,
				servername: /^\d+\.\d+\.\d+\.\d+$/.test(context.host)
					? undefined
					: context.host,
				ALPNProtocols: ["h2", "http/1.1"],
				rejectUnauthorized: false,
			});
			socket.once("secureConnect", () => resolve(socket));
			socket.once("error", reject);
		});
	}

	/**
	 * The whole life of one stream: record the request, forward it, record the
	 * response.
	 * @param {import("node:http2").ServerHttp2Stream} stream
	 * @param {Record<string, unknown>} headers
	 * @param {H2Context} context
	 */
	async function forward(stream, headers, context) {
		const startedAt = Date.now();
		const method = String(headers[":method"] ?? "GET");
		const target = String(headers[":path"] ?? "/");
		const reqHead = requestHead(method, target, headers);

		/** @type {Buffer[]} */
		const reqChunks = [];
		let reqBytes = 0;
		stream.on("data", (chunk) => {
			// the same ceiling the HTTP/1.1 path applies to a body
			if (reqBytes < maxBodyBytes) {
				reqChunks.push(/** @type {Buffer} */ (chunk));
				reqBytes += chunk.length;
			}
		});
		stream.on("error", () => undefined);

		/** @type {{ id: number }} */
		const holder = { id: -1 };
		let settled = false;
		/** @type {number | null} */
		let status = null;
		/** @type {Buffer | null} */
		let resHead = null;
		/** @type {import("../store/blobs.js").StoredBody | null} */
		let storedRes = null;
		/** @type {string | null} */
		let resContentType = null;
		/** @type {import("node:http2").ClientHttp2Session | null} */
		let upstreamSession = null;
		/** @type {tls.TLSSocket | null} */
		let upstreamSocket = null;

		/**
		 * @param {"complete" | "error"} state
		 * @param {string | null} error
		 */
		const settle = (state, error) => {
			if (settled) return;
			settled = true;
			const finishStatus = status;
			const finishHead = resHead;
			const finishBody = storedRes;
			const finishType = resContentType;
			// the id is read *inside* the queued write: createFlow runs on the
			// same queue and a fast response can settle before that callback ran
			// (`holder.id` is still -1 here otherwise) — the lesson the WebSocket
			// recorder learned the same way
			opts.writer.enqueue(() => {
				const id = holder.id;
				if (id <= 0) return;
				finishFlow(opts.db, id, {
					state,
					error,
					status: finishStatus,
					durationMs: Date.now() - startedAt,
					resHead: finishHead,
					resBody: finishBody,
					resContentType: finishType,
				});
				emitFlowEvent({
					kind: "done",
					id,
					state,
					status: finishStatus,
					length: finishBody?.len ?? 0,
					error: error ?? null,
				});
			});
			upstreamSession?.close();
			upstreamSocket?.destroy();
		};

		/** @param {number} resStatus @param {Record<string, unknown>} resHeaders @param {NodeJS.ReadableStream} body */
		const deliver = (resStatus, resHeaders, body) => {
			/** @type {Record<string, string | string[]>} */
			const out = { ":status": String(resStatus) };
			for (const [name, value] of Object.entries(toH2Headers(resHeaders))) {
				out[name] = value;
			}
			if (!stream.destroyed) stream.respond(out);

			/** @type {Buffer[]} */
			const chunks = [];
			let bytes = 0;
			body.on("data", (chunk) => {
				const buf = /** @type {Buffer} */ (chunk);
				if (bytes < maxBodyBytes) {
					chunks.push(buf);
					bytes += buf.length;
				}
				if (!stream.destroyed) stream.write(buf);
			});
			body.on("end", () => {
				if (!stream.destroyed) stream.end();
				const raw = Buffer.concat(chunks);
				const stored = storeBody(opts.blobStore, raw);
				status = resStatus;
				resHead = responseHead(resStatus, resHeaders);
				storedRes = stored;
				resContentType = headerOf(resHeaders, "content-type");
				const head = resHead;
				opts.writer.enqueue(() => {
					const id = holder.id;
					if (id <= 0) return;
					recordFlowText(opts.db, id, {
						host: context.host,
						target,
						reqHeaders: decodeText(reqHead),
						resHeaders: decodeText(head),
						reqBody: decodeText(reqBodyRaw.subarray(0, storedReq.len)),
						resBody: decodeText(raw.subarray(0, stored.len)),
					});
				});
				settle("complete", null);
			});
			body.on("error", (err) => {
				if (!stream.destroyed) {
					stream.close(http2.constants.NGHTTP2_INTERNAL_ERROR);
				}
				settle("error", err instanceof Error ? err.message : String(err));
			});
		};

		// the request body first: the flow row must be complete from the first
		// read, exactly like the HTTP/1.x path (raw bytes stored before parsing)
		await new Promise((resolve) => {
			if (stream.readableEnded) {
				resolve(undefined);
				return;
			}
			stream.once("end", () => resolve(undefined));
			stream.once("close", () => resolve(undefined));
		});
		const reqBodyRaw = Buffer.concat(reqChunks);
		const storedReq = storeBody(opts.blobStore, reqBodyRaw);

		opts.writer.enqueue(() => {
			holder.id = createFlow(opts.db, {
				source: "proxy",
				scheme: "https",
				host: context.host,
				port: context.port,
				method,
				target,
				reqHead,
				reqBody: storedReq,
				httpVersion: "HTTP/2",
				// Node owns the framing: what is stored is the decoded message,
				// and the schema says so (ADR-19)
				fidelity: "reconstructed",
				...(context.tlsInfo == null
					? {}
					: { tlsInfo: JSON.stringify(context.tlsInfo) }),
				inScope: matchScope(listScopeRules(opts.db), context.host, target),
			});
			emitFlowEvent({
				kind: "new",
				id: holder.id,
				scheme: "https",
				host: context.host,
				port: context.port,
				method,
				target,
			});
		});

		try {
			upstreamSocket = await connectUpstream(context);
			if (upstreamSocket.alpnProtocol === "h2") {
				const session = http2.connect(
					`https://${context.host}:${context.port}`,
					{ createConnection: () => /** @type {any} */ (upstreamSocket) },
				);
				upstreamSession = session;
				await new Promise((resolve, reject) => {
					session.once("connect", () => resolve(undefined));
					session.once("error", reject);
				});
				/** @type {Record<string, string>} */
				const outbound = { ":method": method, ":path": target };
				const authority = headerOf(headers, ":authority");
				if (authority !== null) outbound[":authority"] = authority;
				for (const [name, value] of Object.entries(toH2Headers(headers))) {
					outbound[name] = Array.isArray(value) ? value.join(", ") : value;
				}
				const req = session.request(outbound);
				req.on("response", (resHeaders) => {
					deliver(Number(resHeaders[":status"] ?? 0), resHeaders, req);
				});
				req.on("error", (err) => {
					settle("error", err.message);
				});
				if (reqBodyRaw.length > 0) req.write(reqBodyRaw);
				req.end();
			} else {
				// the origin is HTTP/1.1 and the browser's session with us is
				// already h2, so the message is translated over the TLS socket
				// this bridge already negotiated (https.request with an explicit
				// connection: the protocol is ours to pick, not a second
				// handshake's)
				const authority =
					headerOf(headers, ":authority") ?? `${context.host}:${context.port}`;
				const req = https.request({
					method,
					path: target,
					headers: { ...toH1Headers(headers), host: authority },
					// the socket is already connected and negotiated; these just
					// keep Node's client from opening its own
					host: context.host,
					port: context.port,
					servername: context.host,
					agent: false,
					rejectUnauthorized: false,
					/** @returns {tls.TLSSocket} */
					createConnection: () => /** @type {any} */ (upstreamSocket),
				});
				req.on("response", (res) => {
					deliver(res.statusCode ?? 0, res.headers, res);
				});
				req.on("error", (err) => {
					if (!stream.destroyed && !stream.headersSent) {
						stream.respond({ ":status": 502, "content-type": "text/plain" });
						stream.end(`proxy: ${err.message}`);
					}
					settle("error", err.message);
				});
				if (reqBodyRaw.length > 0) req.write(reqBodyRaw);
				req.end();
			}
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			if (!stream.destroyed) {
				stream.respond({ ":status": 502, "content-type": "text/plain" });
				stream.end(`proxy: ${message}`);
			}
			settle("error", message);
		}
	}

	return {
		/**
		 * Pipes a negotiated h2 TLS socket into the h2 server through a
		 * loopback connection, remembering the CONNECT target for its streams.
		 * @param {tls.TLSSocket} socket
		 * @param {H2Context} context
		 */
		attach(socket, context) {
			void ensureRelay().then((port) => {
				if (socket.destroyed) return;
				const loop = net.connect(port, "127.0.0.1");
				loops.add(loop);
				loop.on("close", () => loops.delete(loop));
				loop.once("connect", () => {
					contexts.set(/** @type {number} */ (loop.localPort), context);
					socket.pipe(loop);
					loop.pipe(socket);
				});
				loop.on("error", () => socket.destroy());
				socket.on("close", () => {
					if (loop.localPort !== undefined) {
						contexts.delete(loop.localPort);
					}
					loop.destroy();
				});
			});
		},
		close() {
			for (const session of sessions) session.destroy();
			sessions.clear();
			for (const loop of loops) loop.destroy();
			loops.clear();
			relay.close();
			server.close();
		},
		connections() {
			return sessions.size;
		},
	};
}
