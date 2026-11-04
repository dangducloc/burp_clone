import { randomUUID } from "node:crypto";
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
 * The port the request states explicitly, null when it does not. An
 * absolute-form target or a `Host: host:port` header pins the port; a bare
 * `Host: host` does not (the 80 is an inference, not a statement).
 * @param {import("../http/model.js").HttpHead} req
 * @returns {number | null}
 */
function explicitPort(req) {
	if (req.target !== undefined && /^https?:\/\//i.test(req.target)) {
		try {
			const u = new URL(req.target);
			return u.port === "" ? null : Number(u.port);
		} catch {
			return null;
		}
	}
	const host = findHeader(req.headers, "host");
	if (host === null) return null;
	const m = /:(\d+)$/.exec(host.trim());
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
 * @param {"http" | "https"} [opts.scheme] - caller's scheme hint (e.g. from a
 *   captured flow); the request's own bytes always win when they state one
 * @param {number} [opts.port] - caller's port hint, used only when the
 *   request does not state a port itself
 * @param {import("./hooks.js").HookRegistry} [opts.hooks] - observe-only hooks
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
	// scheme: an absolute-form target states its own; otherwise the caller's
	// hint (a captured flow's scheme) beats the http default
	const absoluteForm =
		req.target !== undefined && /^https?:\/\//i.test(req.target);
	const scheme =
		!absoluteForm && opts.scheme !== undefined
			? opts.scheme
			: req.target?.startsWith("https://")
				? "https"
				: "http";
	// port: an explicit port in the request always wins; the hint fills the
	// gap the bare Host header leaves (defaulting to 80 would turn a captured
	// https flow into a plaintext request)
	const port =
		opts.port !== undefined && explicitPort(req) === null
			? opts.port
			: target.port;
	const routedTarget = { ...target, port };

	// ADR-9 tier 2: tool-initiated traffic only ever touches in-scope targets
	const inScope = matchScope(
		listScopeRules(db),
		routedTarget.host,
		routedTarget.path,
	);
	if (!inScope) {
		addAuditEntry(db, {
			actor: "system",
			action: "send-blocked-out-of-scope",
			params: JSON.stringify({
				source,
				host: routedTarget.host,
				port: routedTarget.port,
				path: routedTarget.path,
			}),
			resultSummary: `blocked ${source} send to ${routedTarget.host}:${routedTarget.port}`,
		});
		throw new OutOfScopeError(routedTarget);
	}

	// already aborted before anything was opened — no flow, no connection
	if (signal?.aborted) {
		throw new AbortedError();
	}

	const startedAt = Date.now();
	const wire = serializeForwardedRequest(req);
	const reqHead = raw.subarray(0, req.headEnd);
	const exchangeId = randomUUID();
	const storedReq = storeBody(
		opts.blobStore ?? null,
		raw.subarray(req.headEnd),
	);
	const flowId = createFlow(db, {
		source,
		scheme,
		host: routedTarget.host,
		port: routedTarget.port,
		method: req.method ?? "GET",
		target: routedTarget.path,
		httpVersion: req.version ?? null,
		reqHead,
		reqBody: storedReq,
		inScope: true,
		parentFlowId: opts.parentFlowId ?? null,
		exchangeId,
	});
	// M12 hooks: observe-only, dispatched before the request goes out — the
	// tool path is the same traffic the proxy sees, so hooks apply here too
	opts.hooks?.dispatch(
		"on_request",
		{
			flowId,
			exchangeId,
			scheme,
			host: routedTarget.host,
			port: routedTarget.port,
			method: req.method ?? "GET",
			target: routedTarget.path,
			reqHead,
			reqBody: raw.subarray(req.headEnd),
		},
		undefined,
	);
	emitFlowEvent({
		kind: "new",
		id: flowId,
		scheme,
		host: routedTarget.host,
		port: routedTarget.port,
		method: req.method ?? "GET",
		target: routedTarget.path,
	});

	/** @type {net.Socket | null} */
	let sock = null;
	try {
		sock =
			scheme === "https"
				? tls.connect({
						host: routedTarget.host,
						port: routedTarget.port,
						servername: net.isIP(routedTarget.host)
							? undefined
							: routedTarget.host,
						ALPNProtocols: ["http/1.1"],
						rejectUnauthorized: false,
					})
				: net.connect(routedTarget.port, routedTarget.host);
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
		const resHeadParsed =
			headEnd === -1 ? null : parseResponse(resRaw.subarray(0, headEnd));
		finishFlow(db, flowId, {
			state: "complete",
			status,
			durationMs: Date.now() - startedAt,
			resHead: headEnd === -1 ? resRaw : resRaw.subarray(0, headEnd),
			resBody: storedRes,
			resContentType:
				resHeadParsed === null
					? null
					: findHeader(resHeadParsed.headers, "content-type"),
		});
		recordFlowText(db, flowId, {
			host: routedTarget.host,
			target: routedTarget.path,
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
		emitFlowEvent({
			kind: "done",
			id: flowId,
			host: routedTarget.host,
			status,
		});
		// M12 hooks: observe-only, after the response arrived
		opts.hooks?.dispatch(
			"on_response",
			{
				flowId,
				exchangeId,
				scheme,
				host: routedTarget.host,
				port: routedTarget.port,
				method: req.method ?? "GET",
				target: routedTarget.path,
				status,
				reqHead,
				resHead: headEnd === -1 ? resRaw : resRaw.subarray(0, headEnd),
				resBody: headEnd === -1 ? Buffer.alloc(0) : resRaw.subarray(headEnd),
			},
			undefined,
		);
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
			host: routedTarget.host,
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
 *
 * The caller's scheme/port hints (e.g. a captured flow's https:443) apply to
 * the first hop only; each redirect hop derives its own scheme and port from
 * the Location header.
 * @param {object} opts
 * @param {import("better-sqlite3").Database} opts.db
 * @param {Buffer} opts.raw
 * @param {import("../store/blobs.js").BlobStore | null} [opts.blobStore]
 * @param {string} [opts.source]
 * @param {boolean} [opts.followRedirects]
 * @param {number} [opts.maxRedirects]
 * @param {number} [opts.timeoutMs]
 * @param {AbortSignal} [opts.signal] - aborts the send (and any follow-up hop)
 * @param {"http" | "https"} [opts.scheme] - first-hop scheme hint; the
 *   request's own bytes win when they state a scheme
 * @param {number} [opts.port] - first-hop port hint, used only when the
 *   request does not state a port itself
 * @param {import("./hooks.js").HookRegistry} [opts.hooks] - observe-only
 *   hooks fired for this send as well (M12)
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
			...(opts.hooks !== undefined ? { hooks: opts.hooks } : {}),
			// the hints describe the flow the caller captured — redirect hops
			// route themselves from the Location header
			...(parentFlowId === null
				? { scheme: opts.scheme, port: opts.port }
				: {}),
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
