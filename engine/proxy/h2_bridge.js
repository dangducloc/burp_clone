/**
 * HTTP/2 through the MITM (backlog: HTTP/2, stage 2).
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
 * **Stage 2** lifts the three stage-1 limits (ADR-19):
 *
 * - *Match & Replace and Intercept run on h2 traffic.* The rule engine speaks
 *   HTTP/1.1 bytes, so the gates run on the **reconstructed** message — the
 *   same h1.1-shaped bytes the flow stores — and the result is parsed back
 *   into Node's header objects before dispatch. What is stored stays the
 *   original; what flies may differ, exactly like the h1.1 path.
 * - *Upstream sessions are pooled* per origin (`h2_pool.js`): the browser
 *   multiplexes onto one negotiated session instead of paying a handshake
 *   per subresource. HTTP/1.1 origins stay per-request — there is nothing
 *   to multiplex.
 * - *Trailers are reassembled and forwarded.* Both sides' trailer blocks are
 *   recorded in `flow_trailer` (migration 015) and response trailers are
 *   forwarded to the h2 client; request trailers are forwarded to h2
 *   origins. h1.1-origin translation still drops trailers (their wire form
 *   needs chunked framing we do not synthesize) — recorded, not forwarded.
 *
 * Server push stays off.
 */

import http2 from "node:http2";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { findHeadEnd } from "../http/parser.js";
import { applyRules, hasResponseRules } from "../pipeline/rules.js";
import { matchScope } from "../pipeline/scope.js";
import { decodeText, storeBody } from "../store/blobs.js";
import { emitFlowEvent } from "../store/bus.js";
import {
	addFlowTrailers,
	createFlow,
	finishFlow,
	listRules,
	listScopeRules,
	recordFlowText,
} from "../store/repo.js";
import { createH2SessionPool } from "./h2_pool.js";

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
 * @property {net.Socket} [clientSocket] - the raw socket behind the CONNECT,
 *   owner of the idle timeout the intercept holds suspend
 * @property {number} [idleTimeoutMs] - the timeout to restore after a hold
 * @property {number} [holds] - internal: active intercept holds on this socket
 */

/**
 * Lenient parse of a reconstructed h1.1-shaped message back into fields. The
 * rule engine rewrites bytes, so after every rewrite the result is read back
 * the same way it was written. The version token is ignored for requests
 * (`HTTP/2` in our reconstructed line) and IS the status carrier for
 * responses (`HTTP/2 200`). Returns null when no head end exists — a rule
 * that broke the framing falls back to the untouched message.
 * @param {Buffer} buf
 * @returns {{ isResponse: boolean, method: string | null, target: string | null, status: number | null, headers: Record<string, string | string[]>, body: Buffer } | null}
 */
function parseMessage(buf) {
	const headEnd = findHeadEnd(buf);
	if (headEnd === -1) return null;
	const head = buf.toString("latin1", 0, headEnd);
	const lines = head.split(/\r?\n/);
	const first = lines[0] ?? "";
	const parts = first.split(" ");
	const isResponse = /^HTTP\//.test(parts[0] ?? "");
	/** @type {Record<string, string | string[]>} */
	const headers = {};
	for (const line of lines.slice(1)) {
		if (line === "") continue;
		const idx = line.indexOf(":");
		if (idx === -1) continue;
		const name = line.slice(0, idx).trim().toLowerCase();
		const value = line.slice(idx + 1).trim();
		const existing = headers[name];
		if (existing === undefined) headers[name] = value;
		else if (Array.isArray(existing)) existing.push(value);
		else headers[name] = [existing, value];
	}
	return {
		isResponse,
		method: isResponse ? null : (parts[0] ?? null),
		target: isResponse
			? null
			: parts.length >= 3
				? parts.slice(1, -1).join(" ")
				: (parts[1] ?? null),
		status: isResponse ? Number(parts[1] ?? 0) || null : null,
		headers,
		body: buf.subarray(headEnd),
	};
}

/**
 * @param {Record<string, unknown>} headers
 * @returns {number}
 */
function trailerCount(headers) {
	return Object.keys(headers).length;
}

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
 * search, the viewers and the M&R rule engine speak. `:authority` becomes
 * Host.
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
	if (authority !== undefined) lines.splice(1, 0, `Host: ${String(authority)}`);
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
 * Trailer access for the two origin response shapes: an h2 stream delivers
 * its trailing HEADERS block on the `'trailers'` event (before `'end'`), an
 * HTTP/1.1 `IncomingMessage` exposes `.trailers` once `'end'` fired.
 * @param {import("node:http2").ClientHttp2Stream | import("node:http").IncomingMessage} body
 * @returns {{ now(): Record<string, string | string[]> }}
 */
function trailerSource(body) {
	// an h2 stream has no `trailers` property (the block arrives on the
	// 'trailers' event); an h1.1 IncomingMessage always carries one, empty
	// until 'end'
	if (!("trailers" in body)) {
		/** @type {Record<string, string | string[]>} */
		let seen = {};
		body.on("trailers", (t) => {
			seen = /** @type {Record<string, string | string[]>} */ (t);
		});
		return { now: () => seen };
	}
	/** @type {import("node:http").IncomingMessage} */
	const res = body;
	return {
		now: () =>
			/** @type {Record<string, string | string[]>} */ (res.trailers ?? {}),
	};
}

/**
 * @param {object} opts
 * @param {import("better-sqlite3").Database} opts.db
 * @param {import("../store/blobs.js").BlobStore | null} opts.blobStore
 * @param {import("../store/batch_writer.js").BatchWriter} opts.writer
 * @param {number} opts.maxBodyBytes
 * @param {import("../pipeline/intercept.js").InterceptQueue | null} [opts.intercept]
 * @returns {{ attach(socket: tls.TLSSocket, context: H2Context): void, close(): void, connections(): number }}
 */
export function createH2Bridge(opts) {
	const maxBodyBytes = opts.maxBodyBytes;
	const intercept = opts.intercept ?? null;
	const pool = createH2SessionPool();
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
	 * An intercept hold can outlive the client socket's idle timeout, and the
	 * h2 session rides that raw socket — suspend it for the review window.
	 * Several streams may hold at once; the timeout comes back when the last
	 * one resolves.
	 * @param {H2Context} context
	 */
	function suspendIdle(context) {
		context.holds = (context.holds ?? 0) + 1;
		if (context.holds === 1 && context.clientSocket !== undefined) {
			context.clientSocket.setTimeout(0);
		}
	}

	/** @param {H2Context} context */
	function resumeIdle(context) {
		context.holds = Math.max(0, (context.holds ?? 0) - 1);
		if (
			context.holds === 0 &&
			context.clientSocket !== undefined &&
			!context.clientSocket.destroyed
		) {
			context.clientSocket.setTimeout(context.idleTimeoutMs ?? 30_000);
		}
	}

	/**
	 * One upstream TLS connection offering both protocols, so the origin's ALPN
	 * answer decides how the request is made — no probe, and the HTTP/1.1
	 * fallback costs nothing but the translation. h2 answers are pooled.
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
	 * The whole life of one stream: record the request, gate it (M&R, then
	 * intercept), forward it, gate the response back.
	 * @param {import("node:http2").ServerHttp2Stream} stream
	 * @param {Record<string, unknown>} headers
	 * @param {H2Context} context
	 */
	async function forward(stream, headers, context) {
		const startedAt = Date.now();
		const method0 = String(headers[":method"] ?? "GET");
		const target0 = String(headers[":path"] ?? "/");
		const reqHead0 = requestHead(method0, target0, headers);
		const poolKey = `${context.host}:${context.port}`;

		// request trailers arrive as a trailing HEADERS block, before 'end'
		/** @type {Record<string, string | string[]>} */
		let reqTrailers = {};
		stream.on("trailers", (t) => {
			reqTrailers = /** @type {Record<string, string | string[]>} */ (t);
		});
		stream.on("error", () => undefined);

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
		/** whether upstreamSession belongs to the pool (release, never close) */
		let pooled = false;

		/**
		 * @param {"complete" | "error" | "aborted"} state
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
			if (pooled && upstreamSession !== null) {
				pool.release(poolKey, upstreamSession);
			} else {
				upstreamSession?.close();
			}
			upstreamSocket?.destroy();
		};

		/**
		 * Response without gates: stream through (stage-1 shape) and forward
		 * whatever trailer block the origin appended.
		 * @param {number} resStatus @param {Record<string, unknown>} resHeaders
		 * @param {import("node:http2").ClientHttp2Stream | import("node:http").IncomingMessage} body
		 * @param {{ now(): Record<string, string | string[]> }} trailers
		 */
		const deliver = (resStatus, resHeaders, body, trailers) => {
			/** @type {Record<string, string | string[]>} */
			const out = { ":status": String(resStatus) };
			for (const [name, value] of Object.entries(toH2Headers(resHeaders))) {
				out[name] = value;
			}
			if (!stream.destroyed) {
				stream.respond(out, { waitForTrailers: true });
				stream.once("wantTrailers", () => {
					if (stream.destroyed) return;
					try {
						stream.sendTrailers(trailers.now());
					} catch {
						// the client session died mid-stream — nothing to send
					}
				});
			}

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
				const resTrailers = trailers.now();
				const head = resHead;
				opts.writer.enqueue(() => {
					const id = holder.id;
					if (id <= 0) return;
					if (trailerCount(resTrailers) > 0) {
						addFlowTrailers(opts.db, id, "response", resTrailers);
					}
					recordFlowText(opts.db, id, {
						host: context.host,
						target: target0,
						reqHeaders: decodeText(reqHead0),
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

		/**
		 * Response with gates: buffer the whole body (the rule engine and the
		 * intercept editor work on whole messages), finish the flow with what
		 * the origin sent, then run M&R → intercept → deliver.
		 * @param {number} resStatus @param {Record<string, unknown>} resHeaders
		 * @param {import("node:http2").ClientHttp2Stream | import("node:http").IncomingMessage} body
		 * @param {{ now(): Record<string, string | string[]> }} trailers
		 */
		const deliverGated = (resStatus, resHeaders, body, trailers) => {
			/** @type {Buffer[]} */
			const chunks = [];
			let bytes = 0;
			body.on("data", (chunk) => {
				const buf = /** @type {Buffer} */ (chunk);
				if (bytes < maxBodyBytes) {
					chunks.push(buf);
					bytes += buf.length;
				}
			});
			body.on("error", (err) => {
				if (!stream.destroyed) {
					stream.close(http2.constants.NGHTTP2_INTERNAL_ERROR);
				}
				settle("error", err instanceof Error ? err.message : String(err));
			});
			body.on("end", () => {
				void finishGated(
					resStatus,
					resHeaders,
					Buffer.concat(chunks),
					trailers,
				);
			});
		};

		/**
		 * @param {number} resStatus
		 * @param {Record<string, unknown>} resHeaders
		 * @param {Buffer} raw
		 * @param {{ now(): Record<string, string | string[]> }} trailers
		 */
		const finishGated = async (resStatus, resHeaders, raw, trailers) => {
			const stored = storeBody(opts.blobStore, raw);
			status = resStatus;
			resHead = responseHead(resStatus, resHeaders);
			storedRes = stored;
			resContentType = headerOf(resHeaders, "content-type");
			const resTrailers = trailers.now();
			const head = resHead;
			// the row is finished with what the origin sent before the gates
			// run — exactly like the HTTP/1.x path, where the intercept editor
			// may still change what reaches the browser but never the record
			opts.writer.enqueue(() => {
				const id = holder.id;
				if (id <= 0) return;
				if (trailerCount(resTrailers) > 0) {
					addFlowTrailers(opts.db, id, "response", resTrailers);
				}
				recordFlowText(opts.db, id, {
					host: context.host,
					target: target0,
					reqHeaders: decodeText(reqHead0),
					resHeaders: decodeText(head),
					reqBody: decodeText(reqBodyRaw.subarray(0, storedReq.len)),
					resBody: decodeText(raw.subarray(0, stored.len)),
				});
			});
			settle("complete", null);

			// M5 pipeline on the reconstructed response bytes
			const raw0 = Buffer.concat([head, raw]);
			const outRes = applyRules(rules, "response", raw0);
			let toDeliver = outRes;
			if (interceptOn && intercept !== null) {
				suspendIdle(context);
				const item = intercept.hold(
					"response",
					{
						host: context.host,
						port: context.port,
						status: resStatus,
						scheme: "https",
						http: "h2",
					},
					outRes,
				);
				const outcome = await item.settled;
				resumeIdle(context);
				if (outcome.action === "drop") {
					// the record is complete; the client gets RST_STREAM, the
					// browser retries or fails the fetch — same shape as h1.1
					if (!stream.destroyed) {
						stream.close(http2.constants.NGHTTP2_CANCEL);
					}
					return;
				}
				toDeliver = outcome.raw;
			}
			const parsed = parseMessage(toDeliver);
			const dStatus = parsed?.status ?? resStatus;
			const dHeaders = parsed?.headers ?? resHeaders;
			const dBody = parsed?.body ?? raw;
			/** @type {Record<string, string | string[]>} */
			const out = { ":status": String(dStatus) };
			for (const [name, value] of Object.entries(toH2Headers(dHeaders))) {
				out[name] = value;
			}
			if (stream.destroyed) return;
			stream.respond(out, { waitForTrailers: true });
			stream.once("wantTrailers", () => {
				if (stream.destroyed) return;
				try {
					stream.sendTrailers(resTrailers);
				} catch {
					// the client session died mid-review — nothing to send
				}
			});
			if (dBody.length > 0) stream.write(dBody);
			stream.end();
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

		const inScope = matchScope(listScopeRules(opts.db), context.host, target0);

		opts.writer.enqueue(() => {
			holder.id = createFlow(opts.db, {
				source: "proxy",
				scheme: "https",
				host: context.host,
				port: context.port,
				method: method0,
				target: target0,
				reqHead: reqHead0,
				reqBody: storedReq,
				httpVersion: "HTTP/2",
				// Node owns the framing: what is stored is the decoded message,
				// and the schema says so (ADR-19)
				fidelity: "reconstructed",
				...(context.tlsInfo == null
					? {}
					: { tlsInfo: JSON.stringify(context.tlsInfo) }),
				inScope,
			});
			emitFlowEvent({
				kind: "new",
				id: holder.id,
				scheme: "https",
				host: context.host,
				port: context.port,
				method: method0,
				target: target0,
			});
		});

		if (trailerCount(reqTrailers) > 0) {
			const block = reqTrailers;
			opts.writer.enqueue(() => {
				const id = holder.id;
				if (id <= 0) return;
				addFlowTrailers(opts.db, id, "request", block);
			});
		}

		// M5 pipeline: capture -> scope -> match&replace -> intercept -> forward.
		// The gates run on the reconstructed message (the bytes the flow stores);
		// what flies may differ, exactly like the h1.1 path.
		const rules = inScope ? listRules(opts.db) : [];
		const interceptOn = intercept?.enabled ?? false;
		const reqFull0 = Buffer.concat([reqHead0, reqBodyRaw]);
		const outReq = applyRules(rules, "request", reqFull0);

		/**
		 * Dispatch inputs after every rewrite. Null when a rule broke the
		 * framing — the caller falls back to the untouched message.
		 * @param {Buffer} buf
		 */
		const buildDispatch = (buf) => {
			const parsed = parseMessage(buf);
			if (
				parsed === null ||
				parsed.isResponse ||
				parsed.method === null ||
				parsed.target === null
			) {
				return null;
			}
			const authority =
				headerOf(parsed.headers, "host") ??
				headerOf(headers, ":authority") ??
				`${context.host}:${context.port}`;
			return {
				method: parsed.method,
				target: parsed.target,
				authority,
				headers: parsed.headers,
				body: parsed.body,
			};
		};

		/** @type {{ method: string, target: string, authority: string, headers: Record<string, unknown>, body: Buffer }} */
		let dispatch =
			outReq === reqFull0
				? {
						method: method0,
						target: target0,
						authority:
							headerOf(headers, ":authority") ??
							`${context.host}:${context.port}`,
						headers,
						body: reqBodyRaw,
					}
				: (buildDispatch(outReq) ?? {
						method: method0,
						target: target0,
						authority:
							headerOf(headers, ":authority") ??
							`${context.host}:${context.port}`,
						headers,
						body: reqBodyRaw,
					});

		if (interceptOn && intercept !== null) {
			suspendIdle(context);
			const item = intercept.hold(
				"request",
				{
					host: context.host,
					port: context.port,
					method: method0,
					target: target0,
					scheme: "https",
					http: "h2",
				},
				outReq,
			);
			const outcome = await item.settled;
			resumeIdle(context);
			if (outcome.action === "drop") {
				if (!stream.destroyed) {
					stream.close(http2.constants.NGHTTP2_CANCEL);
				}
				settle("aborted", "dropped-in-intercept");
				return;
			}
			const rebuilt = buildDispatch(outcome.raw);
			if (rebuilt !== null) dispatch = rebuilt;
		}

		try {
			let session = pool.take(poolKey);
			if (session !== null) {
				upstreamSession = session;
				pooled = true;
			} else {
				upstreamSocket = await connectUpstream(context);
				if (upstreamSocket.alpnProtocol === "h2") {
					const fresh = http2.connect(
						`https://${context.host}:${context.port}`,
						{ createConnection: () => /** @type {any} */ (upstreamSocket) },
					);
					// the session owns the socket from here — settle releases the
					// pooled session and must NOT destroy the socket under it
					upstreamSocket = null;
					upstreamSession = fresh;
					session = fresh;
					await new Promise((resolve, reject) => {
						fresh.once("connect", () => resolve(undefined));
						fresh.once("error", reject);
					});
					// pooled from here on: the session outlives this stream
					pool.add(poolKey, fresh);
					pooled = true;
				} else {
					// the origin is HTTP/1.1 and the browser's session with us is
					// already h2, so the message is translated over the TLS socket
					// this bridge already negotiated (https.request with an explicit
					// connection: the protocol is ours to pick, not a second
					// handshake's). Per-request socket — there is nothing to
					// multiplex, and trailers are recorded but not forwarded.
					const req = https.request({
						method: dispatch.method,
						path: dispatch.target,
						headers: {
							...toH1Headers(dispatch.headers),
							host: dispatch.authority,
						},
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
					const gated = interceptOn || hasResponseRules(rules);
					const sink = gated ? deliverGated : deliver;
					req.on("response", (res) => {
						sink(res.statusCode ?? 0, res.headers, res, trailerSource(res));
					});
					req.on("error", (err) => {
						if (!stream.destroyed && !stream.headersSent) {
							stream.respond({ ":status": 502, "content-type": "text/plain" });
							stream.end(`proxy: ${err.message}`);
						}
						settle("error", err.message);
					});
					if (dispatch.body.length > 0) req.write(dispatch.body);
					req.end();
					return;
				}
			}

			// the origin speaks h2: build the outbound stream from the (possibly
			// rewritten) dispatch and multiplex it on the pooled session
			/** @type {Record<string, string>} */
			const outbound = {
				":method": dispatch.method,
				":path": dispatch.target,
				":authority": dispatch.authority,
			};
			for (const [name, value] of Object.entries(
				toH2Headers(dispatch.headers),
			)) {
				if (name === "host") continue; // it became :authority
				outbound[name] = Array.isArray(value) ? value.join(", ") : value;
			}
			const reqHasTrailers = trailerCount(reqTrailers) > 0;
			const req = session.request(
				outbound,
				reqHasTrailers ? { waitForTrailers: true } : undefined,
			);
			if (reqHasTrailers) {
				req.once("wantTrailers", () => {
					try {
						req.sendTrailers(reqTrailers);
					} catch {
						// the session died mid-request — nothing to send
					}
				});
			}
			const gated = interceptOn || hasResponseRules(rules);
			const sink = gated ? deliverGated : deliver;
			req.on("response", (resHeaders) => {
				sink(
					Number(resHeaders[":status"] ?? 0),
					resHeaders,
					req,
					trailerSource(req),
				);
			});
			req.on("error", (err) => {
				settle("error", err.message);
			});
			if (dispatch.body.length > 0) req.write(dispatch.body);
			req.end();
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
			pool.close();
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
