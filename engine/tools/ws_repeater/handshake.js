// WS Repeater handshake (Stage 5.3): builds the upgrade request the operator's
// session sends, connects with the shared sender's TLS posture, and verifies
// the 101 reply (status + Sec-WebSocket-Accept) before any frame flows.
//
// The handshake is rebuilt, never replayed: Sec-WebSocket-Key is regenerated
// on every open (a replayed key could collide with a client that is upgrading
// through the proxy at the same moment), Sec-WebSocket-Extensions offers are
// stripped so sessions stay plain (no permessage-deflate to inflate), and
// body/framing headers cannot make sense on an upgrade. Recorded
// Cookie/Authorization/Origin and other application headers are preserved so
// the origin sees the same identity the browser had.

import { createHash, randomBytes } from "node:crypto";
import net from "node:net";
import tls from "node:tls";
import { findHeader } from "../../http/model.js";
import { findHeadEnd, parseRequest, parseResponse } from "../../http/parser.js";

/** RFC 6455 accept-key GUID. */
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/** Default cap for waiting on the 101 reply. */
export const HANDSHAKE_TIMEOUT_MS = 10_000;

/** Cap on the upgrade reply head (mirrors the proxy's head guard). */
const MAX_HEAD_BYTES = 64 * 1024;

/**
 * Headers rebuilt here (or meaningless on an upgrade) — never copied from the
 * recorded request. Host comes from the resolved target; the websocket
 * framing/extension headers are regenerated; body headers cannot occur.
 */
const STRIP_HEADERS = new Set([
	"host",
	"upgrade",
	"connection",
	"keep-alive",
	"proxy-connection",
	"proxy-authorization",
	"content-length",
	"transfer-encoding",
	"content-type",
	"content-encoding",
	"sec-websocket-key",
	"sec-websocket-version",
	"sec-websocket-extensions",
	"sec-websocket-accept",
	"sec-websocket-protocol",
]);

/**
 * Thrown when the upgrade did not reach a verified 101. `status` carries the
 * HTTP status the origin answered with (null for transport failures), and
 * `resHead` the raw reply head so the flow still records what came back.
 */
export class WsHandshakeError extends Error {
	/**
	 * @param {string} message
	 * @param {number | null} status
	 * @param {Buffer | null} [resHead]
	 */
	constructor(message, status, resHead = null) {
		super(message);
		this.name = "WsHandshakeError";
		this.code = "ws-repeater-handshake-failed";
		this.status = status;
		this.resHead = resHead;
		this.aborted = false;
	}
}

/**
 * Normalizes the request path: always origin-form, starting with "/".
 * @param {string} path
 */
function normalizePath(path) {
	if (path === "") return "/";
	return path.startsWith("/") ? path : `/${path}`;
}

/**
 * Header line sanity: a CRLF inside a name or value would split the request.
 * @param {string} value
 */
function safeHeaderValue(value) {
	return value.replace(/[\r\n]+/g, " ").trim();
}

/**
 * Host header value: the scheme's default port is omitted, like a browser.
 * @param {{ scheme: "ws" | "wss", host: string, port: number }} target
 */
function hostHeaderValue(target) {
	const defaultPort = target.scheme === "wss" ? 443 : 80;
	return target.port === defaultPort
		? target.host
		: `${target.host}:${target.port}`;
}

/**
 * Applies the operator's header edits to the preserved set. Matching is
 * case-insensitive; a value of "" removes the header, any other value
 * replaces every occurrence with one.
 * @param {Array<{ name: string, value: string }>} headers
 * @param {Array<{ name: string, value: string }> | null} [edits]
 * @returns {Array<{ name: string, value: string }>}
 */
function applyHeaderEdits(headers, edits) {
	if (edits === undefined || edits === null || edits.length === 0) {
		return [...headers];
	}
	/** @type {Array<{ name: string, value: string }>} */
	let out = [...headers];
	for (const edit of edits) {
		const name = safeHeaderValue(edit.name);
		if (name === "") continue;
		const lower = name.toLowerCase();
		out = out.filter((h) => h.name.toLowerCase() !== lower);
		const value = safeHeaderValue(edit.value);
		if (value !== "") out.push({ name, value });
	}
	return out;
}

/**
 * Builds the upgrade request bytes from a recorded request head (optional)
 * plus the resolved target and header edits.
 * @param {object} opts
 * @param {"ws" | "wss"} opts.scheme
 * @param {string} opts.host
 * @param {number} opts.port
 * @param {string} opts.path
 * @param {Buffer | null} [opts.reqHead] - a recorded request head; its
 *   application headers (Cookie, Authorization, Origin, …) are preserved
 * @param {Array<{ name: string, value: string }> | null} [opts.headers]
 * @param {(n: number) => Buffer} [opts.rng] - key entropy (injectable in tests)
 * @returns {{ bytes: Buffer, key: string }}
 */
export function buildUpgradeRequest(opts) {
	/** @type {Array<{ name: string, value: string }>} */
	const preserved = [];
	if (opts.reqHead !== null && opts.reqHead !== undefined) {
		const parsed = parseRequest(opts.reqHead);
		for (const h of parsed.headers) {
			if (STRIP_HEADERS.has(h.name.toLowerCase())) continue;
			preserved.push({ name: h.name, value: h.value });
		}
	}
	const headers = applyHeaderEdits(preserved, opts.headers);
	const key = (opts.rng ?? randomBytes)(16).toString("base64");
	const lines = [
		`GET ${normalizePath(opts.path)} HTTP/1.1`,
		`Host: ${hostHeaderValue(opts)}`,
		"Upgrade: websocket",
		"Connection: Upgrade",
		`Sec-WebSocket-Key: ${key}`,
		"Sec-WebSocket-Version: 13",
		...headers.map((h) => `${h.name}: ${safeHeaderValue(h.value)}`),
	];
	return {
		bytes: Buffer.from(`${lines.join("\r\n")}\r\n\r\n`, "latin1"),
		key,
	};
}

/**
 * RFC 6455 4.2.2: base64(SHA-1(key + GUID)) must equal Sec-WebSocket-Accept.
 * @param {string} key
 * @param {string} accept
 */
export function verifyAccept(key, accept) {
	const expected = createHash("sha1")
		.update(`${key}${WS_GUID}`, "latin1")
		.digest("base64");
	return expected === accept;
}

/**
 * Connects to the target with the shared sender's TLS posture
 * (pipeline/send_one.js): certificates are not rejected (penth tooling hits
 * self-signed lab origins), ALPN offers http/1.1, SNI carries non-IP hosts.
 * @param {object} opts
 * @param {"ws" | "wss"} opts.scheme
 * @param {string} opts.host
 * @param {number} opts.port
 * @param {number} [opts.timeoutMs] - connect deadline, defaults to the
 *   handshake timeout
 * @returns {Promise<net.Socket>}
 */
export function connectTarget(opts) {
	return new Promise((resolve, reject) => {
		const socket =
			opts.scheme === "wss"
				? tls.connect({
						host: opts.host,
						port: opts.port,
						servername: net.isIP(opts.host) ? undefined : opts.host,
						ALPNProtocols: ["http/1.1"],
						rejectUnauthorized: false,
					})
				: net.connect(opts.port, opts.host);
		const onConnect = () => {
			cleanup();
			resolve(socket);
		};
		/** @param {Error} err */
		const onError = (err) => {
			cleanup();
			socket.destroy();
			reject(new WsHandshakeError(`connect failed: ${err.message}`, null));
		};
		const onTimeout = () => {
			cleanup();
			socket.destroy();
			reject(
				new WsHandshakeError(
					`connect timed out after ${opts.timeoutMs ?? HANDSHAKE_TIMEOUT_MS} ms`,
					null,
				),
			);
		};
		const cleanup = () => {
			clearTimeout(timer);
			socket.off("connect", onConnect);
			socket.off("error", onError);
		};
		const timer = setTimeout(onTimeout, opts.timeoutMs ?? HANDSHAKE_TIMEOUT_MS);
		timer.unref();
		socket.once("connect", onConnect);
		socket.once("error", onError);
	});
}

/**
 * Reads the upgrade reply head, returning the bytes after it too (they are
 * the first server frames).
 * @param {net.Socket} socket
 * @param {number} deadline
 * @param {AbortSignal | undefined} signal
 * @returns {Promise<{ head: Buffer, trailing: Buffer }>}
 */
function readReplyHead(socket, deadline, signal) {
	return new Promise((resolve, reject) => {
		/** @type {Buffer[]} */
		const chunks = [];
		let total = 0;
		let done = false;
		/** @param {(v: { head: Buffer, trailing: Buffer }) => void} fn */
		const settleHead = (fn) => {
			if (done) return;
			done = true;
			cleanup();
			const buf = Buffer.concat(chunks);
			const end = findHeadEnd(buf);
			if (end === -1) {
				socket.destroy();
				reject(
					new WsHandshakeError("upgrade reply had no complete head", null),
				);
				return;
			}
			fn({ head: buf.subarray(0, end), trailing: buf.subarray(end) });
		};
		/** @param {WsHandshakeError} err */
		const fail = (err) => {
			if (done) return;
			done = true;
			cleanup();
			socket.destroy();
			reject(err);
		};
		/** @param {Buffer} chunk */
		const onData = (chunk) => {
			chunks.push(chunk);
			total += chunk.length;
			if (total > MAX_HEAD_BYTES) {
				fail(new WsHandshakeError("upgrade reply head too large", null));
				return;
			}
			if (findHeadEnd(Buffer.concat(chunks)) !== -1) settleHead(resolve);
		};
		const onError = () =>
			fail(new WsHandshakeError("connection error during handshake", null));
		const onClose = () =>
			fail(new WsHandshakeError("connection closed during handshake", null));
		const onTimeout = () =>
			fail(new WsHandshakeError("handshake timed out", null));
		const onAbort = () => {
			const err = new WsHandshakeError("handshake aborted", null);
			err.aborted = true;
			fail(err);
		};
		const cleanup = () => {
			clearTimeout(timer);
			socket.off("data", onData);
			socket.off("error", onError);
			socket.off("close", onClose);
			signal?.removeEventListener("abort", onAbort);
		};
		const timer = setTimeout(onTimeout, Math.max(1, deadline - Date.now()));
		timer.unref();
		socket.on("data", onData);
		socket.once("error", onError);
		socket.once("close", onClose);
		if (signal !== undefined) {
			if (signal.aborted) {
				onAbort();
				return;
			}
			signal.addEventListener("abort", onAbort, { once: true });
		}
	});
}

/**
 * Connects, sends the upgrade request and requires a verified 101 reply.
 * On any failure the socket is destroyed before the error propagates.
 * @param {object} opts
 * @param {"ws" | "wss"} opts.scheme
 * @param {string} opts.host
 * @param {number} opts.port
 * @param {Buffer} opts.bytes - the upgrade request bytes
 * @param {string} opts.key - the Sec-WebSocket-Key the bytes carry
 * @param {number} [opts.timeoutMs]
 * @param {AbortSignal} [opts.signal]
 * @param {(socket: net.Socket) => void} [opts.onSocket] - called as soon as
 *   the socket exists, so a kill-switch cut can destroy it mid-handshake
 * @returns {Promise<{ socket: net.Socket, resHead: Buffer, trailing: Buffer }>}
 */
export async function performHandshake(opts) {
	const timeoutMs = opts.timeoutMs ?? HANDSHAKE_TIMEOUT_MS;
	const socket = await connectTarget(opts);
	opts.onSocket?.(socket);
	try {
		socket.setNoDelay(true);
		socket.write(opts.bytes);
		const { head, trailing } = await readReplyHead(
			socket,
			Date.now() + timeoutMs,
			opts.signal,
		);
		const parsed = parseResponse(head);
		const rawStatus = parsed.statusCode;
		const status =
			typeof rawStatus === "number" && !Number.isNaN(rawStatus)
				? rawStatus
				: null;
		if (status !== 101) {
			throw new WsHandshakeError(
				`upgrade refused with HTTP ${status ?? "?"}`,
				status,
				head,
			);
		}
		const accept = findHeader(parsed.headers, "sec-websocket-accept");
		if (accept === null || !verifyAccept(opts.key, accept)) {
			throw new WsHandshakeError(
				"Sec-WebSocket-Accept mismatch — the peer is not a RFC 6455 endpoint",
				101,
				head,
			);
		}
		return { socket, resHead: head, trailing };
	} catch (err) {
		socket.destroy();
		throw err;
	}
}
