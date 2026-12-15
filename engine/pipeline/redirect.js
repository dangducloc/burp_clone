// Redirect handling for the shared sender (extracted from sender.js so no
// file crosses the 400-line rule).
import { findHeader } from "../http/model.js";
import { findHeadEnd, parseRequest, parseResponse } from "../http/parser.js";

export const DEFAULT_MAX_REDIRECTS = 8;
export const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * Brackets an IPv6 hostname so it is valid inside a URL or Host header.
 * Idempotent: hosts parsed from Host headers or URLs may already carry
 * brackets, and double-bracketing breaks both.
 * @param {string} host
 * @returns {string}
 */
function bracketIpv6(host) {
	return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

/**
 * Builds the request bytes for a redirect hop. 307/308 keep the method and
 * body (any method that can carry one — not just POST/PUT); 301/302/303
 * degrade to GET without a body (de-facto browser behavior). Host header and
 * start line are rewritten; other header bytes are preserved verbatim.
 * @param {import("../http/model.js").HttpHead} req - the previous request
 * @param {{ method: string, host: string, port: number, scheme: "http" | "https", path: string }} next
 * @param {{ stripCredentials?: boolean }} [opts]
 * @returns {Buffer}
 */
export function buildRedirectRequest(req, next, opts = {}) {
	const hostHeader =
		(next.scheme === "https" && next.port === 443) ||
		(next.scheme === "http" && next.port === 80)
			? bracketIpv6(next.host)
			: `${bracketIpv6(next.host)}:${next.port}`;
	// `next.method` is already final: GET/HEAD means the hop degraded (or was
	// always bodyless) — drop the body and its framing headers; anything else
	// survived the redirect and keeps both
	const keepBody = next.method !== "GET" && next.method !== "HEAD";
	/** @type {string[]} */
	const lines = [
		`${next.method} ${next.path} ${req.version ?? "HTTP/1.1"}`,
		`Host: ${hostHeader}`,
	];
	for (const h of req.headers) {
		const lower = h.name.toLowerCase();
		if (lower === "host") continue;
		if (
			opts.stripCredentials === true &&
			(lower === "authorization" ||
				lower === "proxy-authorization" ||
				lower === "cookie")
		) {
			continue;
		}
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
 * Resolves a Location header value against the hop that was just sent
 * (`routed` — where the previous request actually went, from sendOne's
 * return). Handles absolute URLs, relative references (`../up`, `down`,
 * query-only `?q=2`) and fragments; returns null for anything unresolvable
 * or outside http/https, so the caller stops following instead of crashing.
 * @param {string} location
 * @param {{ scheme: "http" | "https", host: string, port: number, path: string }} routed
 * @returns {{ scheme: "http" | "https", host: string, port: number, path: string } | null}
 */
export function resolveLocation(location, routed) {
	const value = location.trim();
	if (value === "") return null;
	const base = `${routed.scheme}://${bracketIpv6(routed.host)}:${routed.port}${routed.path || "/"}`;
	let u;
	try {
		u = new URL(value, base);
	} catch {
		return null; // malformed Location (e.g. "http://") — unfollowable
	}
	if (u.protocol !== "http:" && u.protocol !== "https:") return null;
	return {
		scheme: u.protocol === "https:" ? "https" : "http",
		// URL hands IPv6 hosts out bracketed; store bare and bracket only
		// where the wire format needs it (Host header, base URL, loop key)
		host: u.hostname.replace(/^\[(.+)\]$/, "$1"),
		port: u.port === "" ? (u.protocol === "https:" ? 443 : 80) : Number(u.port),
		// the fragment never goes on the wire; URL already drops it for
		// absolute Locations and pathname+search keeps relative ones clean
		path: `${u.pathname}${u.search}`,
	};
}

/**
 * The next redirect hop — request bytes plus the routing for the next
 * connection and a loop-detection key — or null when `last` is not a
 * followable redirect. 307/308 keep the method and body; 301/302/303 degrade
 * to GET for anything but GET/HEAD.
 *
 * `routed` is where the request that produced `last` actually went (sendOne's
 * return value): redirect hops go out origin-form, so the next hop's bytes
 * alone don't carry a scheme — relative Locations must resolve against the
 * real base or an https hop would silently degrade to plaintext.
 * @param {Buffer} raw - the request that produced `last`
 * @param {{ status: number | null, resRaw: Buffer }} last
 * @param {{ scheme: "http" | "https", host: string, port: number, path: string }} routed
 * @returns {{ raw: Buffer, scheme: "http" | "https", host: string, port: number, path: string, key: string } | null}
 */
export function nextHop(raw, last, routed) {
	if (last.status === null) return null;
	if (!REDIRECT_STATUSES.has(last.status)) return null;
	const headEnd = findHeadEnd(last.resRaw);
	if (headEnd === -1) return null;
	const res = parseResponse(last.resRaw.subarray(0, headEnd));
	const location = findHeader(res.headers, "location");
	if (location === null) return null; // resolveLocation rejects empty values
	const next = resolveLocation(location, routed);
	if (next === null) return null;
	const req = parseRequest(raw);
	const method =
		last.status === 307 || last.status === 308
			? (req.method ?? "GET")
			: req.method === "GET" || req.method === "HEAD"
				? req.method
				: "GET";
	const crossOrigin =
		routed.scheme !== next.scheme ||
		routed.port !== next.port ||
		routed.host.toLowerCase() !== next.host.toLowerCase();
	return {
		raw: buildRedirectRequest(
			req,
			{ ...next, method },
			{ stripCredentials: crossOrigin },
		),
		scheme: next.scheme,
		host: next.host,
		port: next.port,
		path: next.path,
		key: `${method} ${next.scheme}://${bracketIpv6(next.host)}:${next.port}${next.path}`,
	};
}
