import net from "node:net";
import tls from "node:tls";
import { findHeader } from "../http/model.js";
import {
	findHeadEnd,
	parseRequest,
	parseResponse,
	resolveTarget,
	responseComplete,
} from "../http/parser.js";
import { serializeForwardedRequest } from "../http/serializer.js";
import { decodeText, storeBody } from "../store/blobs.js";
import { emitFlowEvent } from "../store/bus.js";
import {
	addAuditEntry,
	createFlow,
	finishFlow,
	listScopeRules,
	recordFlowText,
} from "../store/repo.js";
import { matchScope } from "./scope.js";

/**
 * The shared sender (M6): every tool-initiated request (Repeater now,
 * Intruder and the agent later) goes through here. Two duties:
 *
 *  1. ADR-9 tier 2 — the target MUST be in scope. The sender refuses to
 *     open a connection otherwise, no matter what the caller asked for.
 *     Safety lives in the engine, not in the caller (ADR-7).
 *  2. ADR-2 — bytes are the source of truth. The request is parsed leniently
 *     only to route it (target, framing); the wire bytes are the user's
 *     bytes, so malformed requests still reach the origin intact.
 *
 * Each send is recorded as a flow (`source = "repeater"` today) and emitted
 * over the WS bus, so History and the UI update live.
 */

/** Thrown when a tool-initiated request targets something out of scope. */
export class OutOfScopeError extends Error {
	/**
	 * @param {{ host: string, port: number, path: string }} target
	 */
	constructor(target) {
		super(`out-of-scope target ${target.host}:${target.port}${target.path}`);
		this.name = "OutOfScopeError";
		this.target = target;
	}
}

/** Thrown when a request cannot be routed at all. */
export class InvalidRequestError extends Error {
	/**
	 * @param {string} message
	 */
	constructor(message) {
		super(message);
		this.name = "InvalidRequestError";
	}
}

/**
 * Thrown when a send is aborted through its `AbortSignal` (Intruder cancel,
 * pause). The socket is destroyed, the flow is finished as `aborted`, and no
 * response bytes are recorded.
 */
export class AbortedError extends Error {
	/**
	 * @param {string} [message]
	 */
	constructor(message = "aborted") {
		super(message);
		this.name = "AbortedError";
	}
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_REDIRECTS = 8;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * Reads one full HTTP response from a connected socket (or until it closes).
 * When a signal aborts, the socket is destroyed and the promise rejects with
 * {@link AbortedError} — an aborted read never looks like a short response.
 * @param {net.Socket} sock
 * @param {number} timeoutMs
 * @param {AbortSignal} [signal]
 * @returns {Promise<Buffer>}
 */
function readResponse(sock, timeoutMs, signal) {
	return new Promise((resolve, reject) => {
		/** @type {Buffer[]} */
		const chunks = [];
		let settled = false;
		const cleanup = () => {
			sock.setTimeout(0);
			sock.off("data", onData);
			sock.off("close", onClose);
			sock.off("error", onError);
			sock.off("timeout", onTimeout);
			signal?.removeEventListener("abort", onAbort);
		};
		/** @param {Buffer} chunk */
		const onData = (chunk) => {
			chunks.push(chunk);
			const raw = Buffer.concat(chunks);
			if (findHeadEnd(raw) === -1) return;
			if (responseComplete(parseResponse(raw), raw.length, false)) {
				settled = true;
				cleanup();
				resolve(raw);
			}
		};
		const onClose = () => {
			if (settled) return;
			settled = true;
			cleanup();
			resolve(Buffer.concat(chunks));
		};
		/** @param {Error} err */
		const onError = (err) => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(err);
		};
		const onTimeout = () => {
			if (settled) return;
			settled = true;
			cleanup();
			sock.destroy();
			reject(new Error("upstream-timeout"));
		};
		const onAbort = () => {
			if (settled) return;
			settled = true;
			cleanup();
			sock.destroy();
			reject(new AbortedError());
		};
		sock.on("data", onData);
		sock.on("close", onClose);
		sock.on("error", onError);
		sock.on("timeout", onTimeout);
		signal?.addEventListener("abort", onAbort, { once: true });
		sock.setTimeout(timeoutMs);
	});
}

/**
 * Parses the status code out of a response head, null when unparseable.
 * @param {Buffer} resRaw
 * @returns {number | null}
 */
function statusOfBuffer(resRaw) {
	const headEnd = findHeadEnd(resRaw);
	if (headEnd === -1) return null;
	const line = resRaw.toString("latin1", 0, headEnd).split("\r\n", 1)[0] ?? "";
	const m = /^HTTP\/\d(?:\.\d)?\s+(\d{3})/.exec(line);
	return m === null ? null : Number(m[1]);
}

/**
 * Routes + sends one request and records the flow.
 * @param {object} opts
 * @param {import("better-sqlite3").Database} opts.db
 * @param {import("../store/blobs.js").BlobStore | null} [opts.blobStore]
 * @param {Buffer} opts.raw - exact user-supplied request bytes
 * @param {string} opts.source - flow source, e.g. "repeater"
 * @param {number | null} [opts.parentFlowId] - redirect chain linking
 * @param {number} [opts.timeoutMs]
 * @param {AbortSignal} [opts.signal] - aborts the send; the flow ends `aborted`
 * @returns {Promise<{ flowId: number, status: number | null, resRaw: Buffer }>}
 */
async function sendOne(opts) {
	const { db, raw, source } = opts;
	const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const signal = opts.signal;

	if (findHeadEnd(raw) === -1) {
		throw new InvalidRequestError(
			"request head is not terminated (missing blank line after headers)",
		);
	}
	const req = parseRequest(raw);
	const target = resolveTarget(req);
	if (target === null) {
		throw new InvalidRequestError(
			"cannot route request: no absolute-form target or Host header",
		);
	}
	const scheme = req.target?.startsWith("https://") ? "https" : "http";

	// ADR-9 tier 2: tool-initiated traffic only ever touches in-scope targets
	const inScope = matchScope(listScopeRules(db), target.host, target.path);
	if (!inScope) {
		addAuditEntry(db, {
			actor: "system",
			action: "send-blocked-out-of-scope",
			params: JSON.stringify({
				source,
				host: target.host,
				port: target.port,
				path: target.path,
			}),
			resultSummary: `blocked ${source} send to ${target.host}:${target.port}`,
		});
		throw new OutOfScopeError(target);
	}

	// already aborted before anything was opened — no flow, no connection
	if (signal?.aborted) {
		throw new AbortedError();
	}

	const startedAt = Date.now();
	const wire = serializeForwardedRequest(req);
	const reqHead = raw.subarray(0, req.headEnd);
	const storedReq = storeBody(
		opts.blobStore ?? null,
		raw.subarray(req.headEnd),
	);
	const flowId = createFlow(db, {
		source,
		scheme,
		host: target.host,
		port: target.port,
		method: req.method ?? "GET",
		target: target.path,
		httpVersion: req.version ?? null,
		reqHead,
		reqBody: storedReq,
		inScope: true,
		parentFlowId: opts.parentFlowId ?? null,
	});
	emitFlowEvent({
		kind: "new",
		id: flowId,
		scheme,
		host: target.host,
		port: target.port,
		method: req.method ?? "GET",
		target: target.path,
	});

	/** @type {net.Socket | null} */
	let sock = null;
	try {
		sock =
			scheme === "https"
				? tls.connect({
						host: target.host,
						port: target.port,
						servername: net.isIP(target.host) ? undefined : target.host,
						ALPNProtocols: ["http/1.1"],
						rejectUnauthorized: false,
					})
				: net.connect(target.port, target.host);
		sock.setNoDelay(true);
		await new Promise((resolve, reject) => {
			/** @param {Error} err */
			const onError = (err) => {
				cleanup();
				reject(err);
			};
			const onConnect = () => {
				cleanup();
				resolve(undefined);
			};
			const onAbort = () => {
				cleanup();
				sock?.destroy();
				reject(new AbortedError());
			};
			const cleanup = () => {
				sock?.off("connect", onConnect);
				sock?.off("error", onError);
				signal?.removeEventListener("abort", onAbort);
			};
			sock?.once("connect", onConnect);
			sock?.once("error", onError);
			if (signal !== undefined) {
				if (signal.aborted) {
					onAbort();
					return;
				}
				signal.addEventListener("abort", onAbort, { once: true });
			}
		});
		if (signal?.aborted) {
			throw new AbortedError();
		}
		sock.write(wire);
		const resRaw = await readResponse(sock, timeoutMs, signal);
		sock.destroy();
		const headEnd = findHeadEnd(resRaw);
		const status = statusOfBuffer(resRaw);
		const storedRes = storeBody(
			opts.blobStore ?? null,
			headEnd === -1 ? Buffer.alloc(0) : resRaw.subarray(headEnd),
		);
		finishFlow(db, flowId, {
			state: "complete",
			status,
			durationMs: Date.now() - startedAt,
			resHead: headEnd === -1 ? resRaw : resRaw.subarray(0, headEnd),
			resBody: storedRes,
		});
		recordFlowText(db, flowId, {
			host: target.host,
			target: target.path,
			reqHeaders: decodeText(reqHead),
			resHeaders: decodeText(
				headEnd === -1 ? resRaw : resRaw.subarray(0, headEnd),
			),
			reqBody: decodeText(
				raw.subarray(req.headEnd, req.headEnd + storedReq.len),
			),
			resBody: decodeText(
				headEnd === -1
					? Buffer.alloc(0)
					: resRaw.subarray(headEnd, headEnd + storedRes.len),
			),
		});
		emitFlowEvent({ kind: "done", id: flowId, host: target.host, status });
		return { flowId, status, resRaw };
	} catch (err) {
		sock?.destroy();
		const reason = err instanceof Error ? err.message : String(err);
		const aborted = err instanceof AbortedError;
		finishFlow(db, flowId, {
			state: aborted ? "aborted" : "error",
			error: reason,
			durationMs: Date.now() - startedAt,
		});
		emitFlowEvent({
			kind: "done",
			id: flowId,
			host: target.host,
			status: null,
		});
		throw err;
	}
}

/**
 * Builds the request bytes for a redirect hop. 307/308 keep the method and
 * body; 301/302/303 degrade to GET without a body (de-facto browser
 * behavior). Host header and start line are rewritten; other header bytes
 * are preserved verbatim.
 * @param {import("../http/model.js").HttpHead} req - the previous request
 * @param {{ method: string, host: string, port: number, scheme: "http" | "https", path: string }} next
 * @returns {Buffer}
 */
function buildRedirectRequest(req, next) {
	const hostHeader =
		(next.scheme === "https" && next.port === 443) ||
		(next.scheme === "http" && next.port === 80)
			? next.host
			: `${next.host}:${next.port}`;
	const keepBody = next.method === "POST" || next.method === "PUT";
	/** @type {string[]} */
	const lines = [
		`${next.method} ${next.path} ${req.version ?? "HTTP/1.1"}`,
		`Host: ${hostHeader}`,
	];
	for (const h of req.headers) {
		const lower = h.name.toLowerCase();
		if (lower === "host") continue;
		if (
			!keepBody &&
			(lower === "content-length" || lower === "transfer-encoding")
		)
			continue;
		lines.push(h.raw.toString("latin1"));
	}
	const body = keepBody ? req.bodyRaw : Buffer.alloc(0);
	return Buffer.concat([
		Buffer.from(lines.join("\r\n"), "latin1"),
		Buffer.from("\r\n\r\n", "latin1"),
		body,
	]);
}

/**
 * Resolves a Location header value against the current request.
 * @param {string} location
 * @param {{ host: string, port: number, scheme: "http" | "https" }} current
 * @returns {{ scheme: "http" | "https", host: string, port: number, path: string }}
 */
function resolveLocation(location, current) {
	if (location.startsWith("http://") || location.startsWith("https://")) {
		const u = new URL(location);
		return {
			scheme: u.protocol === "https:" ? "https" : "http",
			host: u.hostname,
			port:
				u.port === "" ? (u.protocol === "https:" ? 443 : 80) : Number(u.port),
			path: `${u.pathname}${u.search}`,
		};
	}
	const path = location.startsWith("/") ? location : `/${location}`;
	return { ...current, path };
}

/**
 * Sends one request (optionally following redirects, each hop recorded as
 * its own flow linked via parent_flow_id). Scope is re-checked per hop — a
 * redirect to an out-of-scope host is blocked exactly like a direct send.
 * @param {object} opts
 * @param {import("better-sqlite3").Database} opts.db
 * @param {Buffer} opts.raw
 * @param {import("../store/blobs.js").BlobStore | null} [opts.blobStore]
 * @param {string} [opts.source]
 * @param {boolean} [opts.followRedirects]
 * @param {number} [opts.maxRedirects]
 * @param {number} [opts.timeoutMs]
 * @param {AbortSignal} [opts.signal] - aborts the send (and any follow-up hop)
 * @returns {Promise<{ flowId: number, status: number | null, resRaw: Buffer, hops: number[] }>}
 */
export async function sendRaw(opts) {
	const source = opts.source ?? "repeater";
	let raw = opts.raw;
	let parentFlowId = null;
	/** @type {number[]} */
	const hops = [];
	/** @type {{ flowId: number, status: number | null, resRaw: Buffer }} */
	let last = { flowId: 0, status: null, resRaw: Buffer.alloc(0) };

	for (let i = 0; i <= (opts.maxRedirects ?? DEFAULT_MAX_REDIRECTS); i++) {
		if (opts.signal?.aborted) {
			throw new AbortedError();
		}
		last = await sendOne({
			db: opts.db,
			blobStore: opts.blobStore,
			raw,
			source,
			parentFlowId,
			signal: opts.signal,
			timeoutMs: opts.timeoutMs,
		});
		hops.push(last.flowId);
		if (!(opts.followRedirects ?? false)) break;
		if (last.status === null) break;
		if (!REDIRECT_STATUSES.has(last.status)) break;
		const headEnd = findHeadEnd(last.resRaw);
		if (headEnd === -1) break;
		const res = parseResponse(last.resRaw.subarray(0, headEnd));
		const location = findHeader(res.headers, "location");
		if (location === null) break;
		const req = parseRequest(raw);
		const prevTarget = resolveTarget(req);
		if (prevTarget === null) break;
		const prevScheme = req.target?.startsWith("https://") ? "https" : "http";
		const next = resolveLocation(location, {
			host: prevTarget.host,
			port: prevTarget.port,
			scheme: prevScheme,
		});
		const method =
			last.status === 307 || last.status === 308
				? (req.method ?? "GET")
				: req.method === "GET" || req.method === "HEAD"
					? req.method
					: "GET";
		raw = buildRedirectRequest(req, { ...next, method });
		parentFlowId = last.flowId;
	}
	return {
		flowId: last.flowId,
		status: last.status,
		resRaw: last.resRaw,
		hops,
	};
}
