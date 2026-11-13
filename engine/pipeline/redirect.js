// Redirect handling for the shared sender (extracted from sender.js so no
// file crosses the 400-line rule).
import { findHeader } from "../http/model.js";
import {
	findHeadEnd,
	parseRequest,
	parseResponse,
	resolveTarget,
} from "../http/parser.js";

export const DEFAULT_MAX_REDIRECTS = 8;
export const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * Builds the request bytes for a redirect hop. 307/308 keep the method and
 * body; 301/302/303 degrade to GET without a body (de-facto browser
 * behavior). Host header and start line are rewritten; other header bytes
 * are preserved verbatim.
 * @param {import("../http/model.js").HttpHead} req - the previous request
 * @param {{ method: string, host: string, port: number, scheme: "http" | "https", path: string }} next
 * @returns {Buffer}
 */
export function buildRedirectRequest(req, next) {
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
export function resolveLocation(location, current) {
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
 * The next redirect hop's request bytes, or null when `last` is not a
 * followable redirect. 307/308 keep the method; other redirects degrade to
 * GET for anything but GET/HEAD.
 * @param {Buffer} raw - the request that produced `last`
 * @param {{ status: number | null, resRaw: Buffer }} last
 * @returns {Buffer | null}
 */
export function nextHop(raw, last) {
	if (last.status === null) return null;
	if (!REDIRECT_STATUSES.has(last.status)) return null;
	const headEnd = findHeadEnd(last.resRaw);
	if (headEnd === -1) return null;
	const res = parseResponse(last.resRaw.subarray(0, headEnd));
	const location = findHeader(res.headers, "location");
	if (location === null) return null;
	const req = parseRequest(raw);
	const prevTarget = resolveTarget(req);
	if (prevTarget === null) return null;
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
	return buildRedirectRequest(req, { ...next, method });
}
