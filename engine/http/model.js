/**
 * @typedef {Object} HeaderLine
 * @property {string} name - parsed view, trimmed (raw bytes are authoritative)
 * @property {string} value - parsed view, trimmed
 * @property {Buffer} raw - exact bytes of the header line, without EOL
 * @property {Buffer} eol - exact EOL bytes that terminated this line
 */

/**
 * @typedef {Object} StartLine
 * @property {Buffer} raw - exact bytes of the start line, without EOL
 * @property {Buffer} eol - exact EOL bytes that terminated the start line
 */

/**
 * Parsed view of one HTTP message head. Every byte-preserving field carries
 * the original bytes; string fields are convenience views only.
 * @typedef {Object} HttpHead
 * @property {"request" | "response"} kind
 * @property {StartLine} startLine
 * @property {HeaderLine[]} headers - in original order, duplicates preserved
 * @property {Buffer} finalEol - EOL bytes terminating the blank line after the head
 * @property {Buffer} bodyRaw - exact body bytes per framing (may be empty)
 * @property {"content-length" | "chunked" | "until-close" | "none"} bodyKind
 * @property {number | null} contentLength
 * @property {number} headEnd - index just past the head terminator (-1 input: buf.length)
 * @property {number} end - index just past the whole message per its framing
 * @property {string[]} warnings - lenient-parse notes, e.g. "duplicate-content-length"
 * @property {string} [method] - request only
 * @property {string} [target] - request only, raw request target (may be absolute-form)
 * @property {string} [version]
 * @property {number} [statusCode] - response only, NaN when unparseable
 * @property {string} [reason]
 */

/**
 * Case-insensitive first-value lookup.
 * @param {HeaderLine[]} headers
 * @param {string} name
 * @returns {string | null}
 */
export function findHeader(headers, name) {
	const lower = name.toLowerCase();
	for (const h of headers) {
		if (h.name.toLowerCase() === lower) return h.value;
	}
	return null;
}

/**
 * All values for a header name, in order (duplicates included).
 * @param {HeaderLine[]} headers
 * @param {string} name
 * @returns {string[]}
 */
export function headerValues(headers, name) {
	const lower = name.toLowerCase();
	/** @type {string[]} */
	const out = [];
	for (const h of headers) {
		if (h.name.toLowerCase() === lower) out.push(h.value);
	}
	return out;
}

/**
 * Whether any Connection header's comma-separated token list contains the
 * given token (case-insensitive), per RFC 7230 §6.1.
 * @param {HeaderLine[]} headers
 * @param {"close" | "keep-alive" | "upgrade"} token
 * @returns {boolean}
 */
export function connectionWants(headers, token) {
	return headerValues(headers, "connection").some((v) =>
		v
			.toLowerCase()
			.split(",")
			.some((t) => t.trim() === token),
	);
}

/**
 * Parses a request target. Absolute-form targets (proxy style, http/https/ws)
 * yield host, port and the origin-form path; origin-form targets are returned
 * untouched.
 * @param {string} target
 * @returns {{ absolute: boolean, host: string | null, port: number | null, path: string }}
 */
export function parseRequestTarget(target) {
	const m = /^(https?|wss?):\/\/([^/\s]+)(\/.*)?$/.exec(target);
	if (m === null) {
		return { absolute: false, host: null, port: null, path: target };
	}
	const scheme = m[1];
	const authority = m[2];
	const colon = authority.lastIndexOf(":");
	let host = authority;
	let port = scheme === "https" || scheme === "wss" ? 443 : 80;
	if (colon !== -1 && /^\d+$/.test(authority.slice(colon + 1))) {
		host = authority.slice(0, colon);
		port = Number(authority.slice(colon + 1));
	}
	return { absolute: true, host, port, path: m[3] ?? "/" };
}
