/**
 * Rebuilds the head from structured parts. Byte-exact for any input the
 * parser accepted, because every part carries its original bytes — including
 * per-line EOLs, duplicate headers and whitespace.
 * @param {import("./model.js").HttpHead} head
 * @returns {Buffer}
 */
export function serializeHead(head) {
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
