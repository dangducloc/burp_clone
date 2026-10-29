import { findHeadEnd } from "./parser.js";

/**
 * Rebuilds the head from structured parts. Byte-exact for any input the
 * parser accepted, because every part carries its original bytes — including
 * per-line EOLs, duplicate headers and whitespace.
 * @param {import("./model.js").HttpHead} head
 * @returns {Buffer}
 */ export function serializeHead(head) {
	return Buffer.concat([
		head.startLine.raw,
		head.startLine.eol,
		...head.headers.flatMap((h) => [h.raw, h.eol]),
		head.finalEol,
	]);
}

/**
 * Serializes a whole message: head + body. `serialize(parse(buf))` equals
 * `buf.subarray(0, parsed.end)` for every input.
 * @param {import("./model.js").HttpHead} head
 * @returns {Buffer}
 */
export function serialize(head) {
	return Buffer.concat([serializeHead(head), head.bodyRaw]);
}

/**
 * Serializes a request for forwarding to the origin server: absolute-form
 * targets (proxy style) are rewritten to origin-form on the start line only;
 * every other byte, including headers and body, is untouched.
 * @param {import("./model.js").HttpHead} req
 * @returns {Buffer}
 */
export function serializeForwardedRequest(req) {
	const t = req.target ?? "/";
	const originLine = `${req.method ?? "GET"} ${t.startsWith("http://") || t.startsWith("https://") ? requestOriginPath(t) : t} ${req.version ?? "HTTP/1.1"}`;
	return Buffer.concat([
		Buffer.from(originLine, "latin1"),
		req.startLine.eol,
		...req.headers.flatMap((h) => [h.raw, h.eol]),
		req.finalEol,
		req.bodyRaw,
	]);
}

/**
 * @param {string} target - absolute-form request target
 * @returns {string} origin-form path
 */
function requestOriginPath(target) {
	const schemeEnd = target.indexOf("://");
	const slash = target.indexOf("/", schemeEnd === -1 ? 0 : schemeEnd + 3);
	return slash === -1 ? "/" : target.slice(slash);
}

/**
 * Recomputes the Content-Length header so it matches the actual body.
 *
 * A tool that rewrites a body (a rule, or an Intruder payload) changes the
 * body length, and a stale Content-Length makes the request hang on the
 * origin server instead of being answered. Only the header value moves —
 * every other byte of the message is preserved.
 *
 * A message framed with Transfer-Encoding is left alone: chunk sizes belong
 * to the body and are not this function's business.
 * @param {Buffer} buf - the whole message
 * @param {{ addIfMissing?: boolean }} [opts] - add the header when the
 *   message has a body but no Content-Length (needed to frame a rewritten
 *   body at all)
 * @returns {Buffer}
 */
export function syncContentLength(buf, opts = {}) {
	const headEnd = findHeadEnd(buf);
	if (headEnd === -1) return buf;
	const bodyLen = buf.length - headEnd;
	const headText = buf.subarray(0, headEnd).toString("latin1");
	if (/(^|\r\n|\n)Transfer-Encoding(\s*:)/i.test(headText)) return buf;

	const re = /(^|\r\n|\n)(Content-Length)([ \t]*:[ \t]*)(\d+)/i;
	const match = re.exec(headText);
	if (match !== null) {
		const start = (match.index ?? 0) + match[1].length;
		const end = (match.index ?? 0) + match[0].length;
		return Buffer.concat([
			buf.subarray(0, start),
			Buffer.from(`${match[2]}: ${bodyLen}`, "latin1"),
			buf.subarray(end),
		]);
	}
	if (!opts.addIfMissing || bodyLen === 0) return buf;

	const termLen = headText.endsWith("\r\n\r\n")
		? 4
		: headText.endsWith("\n\r\n")
			? 3
			: headText.endsWith("\r\r\n")
				? 3
				: headText.endsWith("\n\n")
					? 2
					: 0;
	if (termLen === 0) return buf;
	const eol = headText.includes("\r\n") ? "\r\n" : "\n";
	const head = headText.slice(0, headText.length - termLen);
	return Buffer.concat([
		Buffer.from(`${head}${eol}Content-Length: ${bodyLen}`, "latin1"),
		Buffer.from(headText.slice(headText.length - termLen), "latin1"),
		buf.subarray(headEnd),
	]);
}
