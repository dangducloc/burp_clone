// Per-send cookie jar (opt-in): seeds from the first request's own Cookie
// header, merges every hop's Set-Cookie responses, and builds the Cookie
// header for the next redirect hop per RFC 6265 (domain/path/secure match).
// The jar lives only for the duration of one sendRaw call — nothing
// persists, nothing is shared across sends. Simplification: entries are
// keyed by name alone (a per-send chain rarely carries same-name cookies
// with different Domain/Path, and name-keying keeps replacement readable).
import { isIP } from "node:net";
import { findHeader, headerValues } from "../http/model.js";
import { findHeadEnd, parseRequest, parseResponse } from "../http/parser.js";

/**
 * @typedef {object} JarEntry
 * @property {string} name
 * @property {string} value
 * @property {string} host - host the cookie was received from
 * @property {string} domain - send-domain (Domain attr, or the host itself)
 * @property {boolean} hostOnly - no Domain attr: exact-host match only
 * @property {string} path
 * @property {boolean} secure
 */

/**
 * @typedef {object} CookieJar
 * @property {Map<string, JarEntry>} entries
 */

/**
 * The request path without its query — cookie path logic never sees "?…".
 * @param {string} path
 * @returns {string}
 */
function pathOnly(path) {
	const q = path.indexOf("?");
	const p = q === -1 ? path : path.slice(0, q);
	return p === "" ? "/" : p;
}

/**
 * RFC 6265 §5.1.4 default-path: everything up to the last "/" (excluded).
 * @param {string} uriPath - request-target path (query included or not)
 * @returns {string}
 */
function defaultPath(uriPath) {
	const p = pathOnly(uriPath);
	const i = p.lastIndexOf("/");
	if (i <= 0) return "/";
	return p.slice(0, i);
}

/**
 * RFC 6265 §5.1.4 domain-match against a stored cookie entry.
 * @param {string} host - the hop's host
 * @param {JarEntry} entry
 * @returns {boolean}
 */
function domainMatch(host, entry) {
	if (entry.hostOnly) return host === entry.host;
	if (host === entry.domain) return true;
	// IP hosts only ever match exactly (no suffix games on 127.0.0.1)
	if (isIP(host) !== 0 || isIP(entry.domain) !== 0) return false;
	return host.endsWith(`.${entry.domain}`);
}

/**
 * RFC 6265 §5.1.4 path-match.
 * @param {string} reqPath - hop request-target path (query included or not)
 * @param {string} cookiePath
 * @returns {boolean}
 */
function pathMatch(reqPath, cookiePath) {
	const p = pathOnly(reqPath);
	if (cookiePath === "/") return true;
	if (p === cookiePath) return true;
	return p.startsWith(cookiePath) && p[cookiePath.length] === "/";
}

/**
 * A jar seeded from the request's own Cookie header(s) — so a captured
 * flow's session cookies survive into the following hops and get merged
 * with what the server sets along the way.
 * @param {Buffer} raw - the first hop's request bytes
 * @param {{ host: string, path: string }} routed - where hop 1 is going
 * @returns {CookieJar}
 */
export function createCookieJar(raw, routed) {
	/** @type {CookieJar} */
	const jar = { entries: new Map() };
	const req = parseRequest(raw);
	const values = headerValues(req.headers, "cookie");
	for (const pair of values.join("; ").split(";")) {
		const eq = pair.indexOf("=");
		if (eq <= 0) continue; // no name (or empty) — not a usable cookie
		const name = pair.slice(0, eq).trim();
		if (name === "") continue;
		jar.entries.set(name, {
			name,
			value: pair.slice(eq + 1).trim(),
			host: routed.host,
			domain: routed.host,
			hostOnly: true,
			path: defaultPath(routed.path),
			secure: false,
		});
	}
	return jar;
}

/**
 * Merges one Set-Cookie value into the jar (or deletes on expiry).
 * @param {CookieJar} jar
 * @param {string} setCookie
 * @param {{ host: string, path: string }} routed - the hop that received it
 */
function storeSetCookie(jar, setCookie, routed) {
	const parts = setCookie.split(";");
	const nv = parts[0] ?? "";
	const eq = nv.indexOf("=");
	const name = (eq === -1 ? nv : nv.slice(0, eq)).trim();
	const value = eq === -1 ? "" : nv.slice(eq + 1).trim();
	if (name === "") return; // "foo" or "" with no name-value pair — ignore

	/** @type {string | null} */
	let domain = null;
	/** @type {string | null} */
	let path = null;
	let secure = false;
	let expires = false; // expired via Max-Age / Expires?
	for (const attr of parts.slice(1)) {
		const aeq = attr.indexOf("=");
		const aname = (aeq === -1 ? attr : attr.slice(0, aeq)).trim().toLowerCase();
		const avalue = aeq === -1 ? "" : attr.slice(aeq + 1).trim();
		if (aname === "domain") {
			domain = avalue.replace(/^\./, "").toLowerCase();
		} else if (aname === "path") {
			path = avalue === "" ? null : avalue;
		} else if (aname === "secure") {
			secure = true;
		} else if (aname === "max-age") {
			const n = Number(avalue);
			if (Number.isFinite(n) && n <= 0) expires = true;
		} else if (aname === "expires") {
			const t = Date.parse(avalue);
			if (!Number.isNaN(t) && t <= Date.now()) expires = true;
		}
	}

	if (expires) {
		jar.entries.delete(name);
		return;
	}
	// a Domain attr that doesn't cover the sending host would poison other
	// hosts — reject the cookie entirely (RFC 6265 §5.3 step 6)
	if (
		domain !== null &&
		!domainMatch(routed.host, {
			name,
			value,
			host: routed.host,
			domain,
			hostOnly: false,
			path: "/",
			secure,
		})
	) {
		return;
	}
	jar.entries.set(name, {
		name,
		value,
		host: routed.host,
		domain: domain ?? routed.host,
		hostOnly: domain === null,
		path: path ?? defaultPath(routed.path),
		secure,
	});
}

/**
 * Merges every Set-Cookie header of a hop response into the jar.
 * @param {CookieJar} jar
 * @param {Buffer} resRaw - the hop's raw response
 * @param {{ host: string, path: string }} routed - where the request went
 */
export function storeFromResponse(jar, resRaw, routed) {
	const headEnd = findHeadEnd(resRaw);
	if (headEnd === -1) return;
	const res = parseResponse(resRaw.subarray(0, headEnd));
	for (const sc of headerValues(res.headers, "set-cookie")) {
		storeSetCookie(jar, sc, routed);
	}
}

/**
 * The Cookie header value for the next hop, or null when no stored cookie
 * matches it (RFC 6265 §5.4).
 * @param {CookieJar} jar
 * @param {{ host: string, path: string, scheme: "http" | "https" }} target
 * @returns {string | null}
 */
export function cookieHeaderFor(jar, target) {
	/** @type {string[]} */
	const pairs = [];
	for (const entry of jar.entries.values()) {
		if (entry.secure && target.scheme !== "https") continue;
		if (!domainMatch(target.host, entry)) continue;
		if (!pathMatch(target.path, entry.path)) continue;
		pairs.push(`${entry.name}=${entry.value}`);
	}
	return pairs.length === 0 ? null : pairs.join("; ");
}

/**
 * Replaces every Cookie header of a request with one built from the jar —
 * or strips them when the jar matches nothing (once the jar is on, it is
 * the source of truth). Expects CRLF head bytes: redirect hops are built
 * that way, and this never runs on the user's original first-hop bytes.
 * @param {Buffer} raw - next-hop request bytes (from nextHop)
 * @param {string | null} cookieValue
 * @returns {Buffer}
 */
export function withCookieHeader(raw, cookieValue) {
	const headEnd = findHeadEnd(raw);
	if (headEnd === -1) return raw;
	const lines = raw.subarray(0, headEnd).toString("latin1").split("\r\n");
	const kept = lines.filter((l) => !/^cookie:/i.test(l));
	if (cookieValue !== null) {
		const hostIdx = kept.findIndex((l, i) => i > 0 && /^host:/i.test(l));
		kept.splice(hostIdx === -1 ? 1 : hostIdx + 1, 0, `Cookie: ${cookieValue}`);
	}
	return Buffer.concat([
		Buffer.from(kept.join("\r\n"), "latin1"),
		raw.subarray(headEnd),
	]);
}

/** Whether a raw request carries any Cookie header at all (tests/debug).
 * @param {Buffer} raw
 * @returns {boolean}
 */
export function hasCookieHeader(raw) {
	const headEnd = findHeadEnd(raw);
	if (headEnd === -1) return false;
	const req = parseRequest(raw.subarray(0, headEnd));
	return findHeader(req.headers, "cookie") !== null;
}
