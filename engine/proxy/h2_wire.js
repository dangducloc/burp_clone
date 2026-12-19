// Byte-shape helpers for the h2 bridge: the lenient parse of reconstructed
// h1.1-shaped messages and the header translation between h2 pseudo-headers
// and HTTP/1.1 wire headers. Extracted from h2_bridge.js so no file crosses
// the 400-line rule.
import { findHeadEnd } from "../http/parser.js";

/** Headers that never survive an h2 → HTTP/1.1 translation. */
export const HOP_BY_HOP = new Set([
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
 * Lenient parse of a reconstructed h1.1-shaped message back into fields. The
 * rule engine rewrites bytes, so after every rewrite the result is read back
 * the same way it was written. The version token is ignored for requests
 * (`HTTP/2` in our reconstructed line) and IS the status carrier for
 * responses (`HTTP/2 200`). Returns null when no head end exists — a rule
 * that broke the framing falls back to the untouched message.
 * @param {Buffer} buf
 * @returns {{ isResponse: boolean, method: string | null, target: string | null, status: number | null, headers: Record<string, string | string[]>, body: Buffer } | null}
 */
export function parseMessage(buf) {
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
export function trailerCount(headers) {
	return Object.keys(headers).length;
}

/**
 * @param {Record<string, unknown>} headers
 * @param {string} name
 * @returns {string | null}
 */
export function headerOf(headers, name) {
	const lower = name.toLowerCase();
	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() === lower) {
			return Array.isArray(value) ? value.join(", ") : String(value);
		}
	}
	return null;
}

/**
 * @param {number} status
 * @param {Record<string, unknown>} headers
 * @returns {Buffer}
 */
export function responseHead(status, headers) {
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
export function toH1Headers(headers) {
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
export function toH2Headers(headers) {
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
