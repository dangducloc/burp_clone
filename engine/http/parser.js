import { findHeader, headerValues, parseRequestTarget } from "./model.js";

const EOL_CRLF = Buffer.from("\r\n", "latin1");
const EOL_LF = Buffer.from("\n", "latin1");

/**
 * Finds the earliest head terminator (blank line) in a buffer.
 * A blank line means two consecutive EOLs. Supported: "\r\n\r\n", "\n\r\n",
 * "\n\n", "\r\r\n". Bare-CR line endings ("\r\r") are not detectable here
 * because the scan keys on LF.
 * @param {Buffer} buf
 * @returns {number} index just past the terminator, or -1 when absent
 */
export function findHeadEnd(buf) {
	for (let i = 0; i < buf.length; i++) {
		if (buf[i] !== 0x0a) continue;
		if (i >= 1 && buf[i - 1] === 0x0a) return i + 1;
		if (i >= 1 && buf[i - 1] === 0x0d) {
			if (i >= 2 && buf[i - 2] === 0x0a) return i + 1;
			if (i >= 2 && buf[i - 2] === 0x0d) return i + 1;
		}
	}
	return -1;
}

/**
 * Splits a head into lines, preserving each line's exact bytes and EOL.
 * @param {Buffer} buf
 * @param {string[]} warnings
 * @returns {Array<{ raw: Buffer, eol: Buffer }>}
 */
function splitLines(buf, warnings) {
	/** @type {Array<{ raw: Buffer, eol: Buffer }>} */
	const lines = [];
	let start = 0;
	for (let i = 0; i < buf.length; i++) {
		if (buf[i] !== 0x0a) continue;
		let lineEnd = i;
		/** @type {Buffer} */
		let eol = EOL_LF;
		if (i > start && buf[i - 1] === 0x0d) {
			lineEnd = i - 1;
			eol = EOL_CRLF;
		}
		lines.push({ raw: buf.subarray(start, lineEnd), eol });
		start = i + 1;
	}
	if (start < buf.length) {
		lines.push({ raw: buf.subarray(start), eol: Buffer.alloc(0) });
		warnings.push("trailing-line-without-eol");
	}
	return lines;
}

/**
 * @param {Buffer} raw
 * @param {string[]} warnings
 * @returns {{ name: string, value: string, raw: Buffer }}
 */
function parseHeaderLine(raw, warnings) {
	const text = raw.toString("latin1");
	const colon = text.indexOf(":");
	if (colon === -1) {
		warnings.push("header-without-colon");
		return { name: text.trim(), value: "", raw };
	}
	return {
		name: text.slice(0, colon).trim(),
		value: text.slice(colon + 1).trim(),
		raw,
	};
}

/**
 * @param {import("./model.js").HeaderLine[]} headers
 * @param {"request" | "response"} kind
 * @param {string[]} warnings
 * @returns {{ bodyKind: "content-length" | "chunked" | "until-close" | "none", contentLength: number | null }}
 */
function detectFraming(headers, kind, warnings) {
	const tes = headerValues(headers, "transfer-encoding").map((v) =>
		v.toLowerCase(),
	);
	if (tes.some((v) => v.includes("chunked"))) {
		return { bodyKind: "chunked", contentLength: null };
	}
	const cls = headerValues(headers, "content-length");
	/** @type {number[]} */
	const nums = [];
	for (const v of cls) {
		if (/^\d+$/.test(v)) {
			nums.push(Number(v));
		} else {
			warnings.push("invalid-content-length");
		}
	}
	if (cls.length > 1) warnings.push("duplicate-content-length");
	if (new Set(nums).size > 1) warnings.push("conflicting-content-length");
	if (nums.length > 0) {
		return { bodyKind: "content-length", contentLength: nums[0] };
	}
	if (kind === "response") {
		return { bodyKind: "until-close", contentLength: null };
	}
	return { bodyKind: "none", contentLength: null };
}

/**
 * @param {Buffer} raw
 * @param {"request" | "response"} kind
 * @param {string[]} warnings
 * @returns {Pick<import("./model.js").HttpHead, "method" | "target" | "version" | "statusCode" | "reason">}
 */
function parseStartLine(raw, kind, warnings) {
	const text = raw.toString("latin1");
	if (kind === "request") {
		const sp1 = text.indexOf(" ");
		const sp2 = sp1 === -1 ? -1 : text.indexOf(" ", sp1 + 1);
		if (sp1 === -1 || sp2 === -1) {
			warnings.push("malformed-request-line");
			return { method: text, target: "", version: "" };
		}
		const method = text.slice(0, sp1);
		const target = text.slice(sp1 + 1, sp2);
		const version = text.slice(sp2 + 1);
		if (!version.startsWith("HTTP/")) warnings.push("malformed-request-line");
		return { method, target, version };
	}
	const m = /^HTTP\/(\d\.\d)[ \t]+(\d{3})[ \t]?(.*)$/.exec(text);
	if (m === null) {
		warnings.push("malformed-status-line");
		return { statusCode: Number.NaN, reason: text };
	}
	return {
		statusCode: Number(m[2]),
		reason: m[3] ?? "",
		version: `HTTP/${m[1]}`,
	};
}

/**
 * Lenient HTTP/1.x head parser. Never normalizes: line order, casing,
 * duplicate headers, whitespace and mixed EOLs are preserved in raw fields.
 * @param {Buffer} buf - one or more messages; parsing stops at this message's end
 * @param {"request" | "response"} kind
 * @param {{ defaultBody?: "none" | "until-close" }} [opts] - request framing when
 *   neither Content-Length nor chunked is present ("until-close" is the right
 *   choice for standalone round-trip parsing, "none" for socket forwarding)
 * @returns {import("./model.js").HttpHead}
 */
function parseHead(buf, kind, opts = {}) {
	/** @type {string[]} */
	const warnings = [];
	const headEnd = findHeadEnd(buf);
	/** @type {Buffer} */
	let headRaw;
	/** @type {Buffer} */
	let rest;
	if (headEnd === -1) {
		warnings.push("missing-head-terminator");
		headRaw = buf;
		rest = buf.subarray(buf.length);
	} else {
		headRaw = buf.subarray(0, headEnd);
		rest = buf.subarray(headEnd);
	}

	const lines = splitLines(headRaw, warnings);
	const startLine = lines[0] ?? { raw: Buffer.alloc(0), eol: Buffer.alloc(0) };
	/** @type {import("./model.js").HeaderLine[]} */
	const headers = [];
	/** @type {Buffer} */
	let finalEol = Buffer.alloc(0);
	/** @type {Array<{ raw: Buffer, eol: Buffer }>} */
	let headerLines;
	if (lines.length > 1 && lines[lines.length - 1].raw.length === 0) {
		finalEol = lines[lines.length - 1].eol;
		headerLines = lines.slice(1, -1);
	} else if (headEnd === -1) {
		// no terminator: everything after the start line is still head content,
		// otherwise serialize() would drop those bytes
		headerLines = lines.slice(1);
	} else {
		// defensive: headEnd found but no trailing blank line — keep all bytes
		warnings.push("missing-final-eol");
		headerLines = lines.slice(1);
	}
	for (const line of headerLines) {
		headers.push({ ...parseHeaderLine(line.raw, warnings), eol: line.eol });
	}
	const eols = new Set(headers.map((h) => h.eol.toString("latin1")));
	if (eols.size > 1) warnings.push("mixed-line-endings");

	const framing = detectFraming(headers, kind, warnings);
	if (
		kind === "request" &&
		framing.bodyKind === "none" &&
		(opts.defaultBody ?? "none") === "until-close"
	) {
		// standalone parsing: treat unframed bytes as read-until-close so round-trips keep them
		framing.bodyKind = "until-close";
	}
	/** @type {Buffer} */
	let bodyRaw;
	if (framing.bodyKind === "content-length" && framing.contentLength !== null) {
		if (rest.length >= framing.contentLength) {
			bodyRaw = rest.subarray(0, framing.contentLength);
		} else {
			warnings.push("truncated-body");
			bodyRaw = rest;
		}
	} else if (framing.bodyKind === "none") {
		if (rest.length > 0) warnings.push("unexpected-trailing-bytes");
		bodyRaw = Buffer.alloc(0);
	} else {
		// chunked and until-close keep the raw remainder; decoding is a view concern
		bodyRaw = rest;
	}

	const start = parseStartLine(startLine.raw, kind, warnings);
	const messageEnd =
		headEnd === -1
			? buf.length
			: headEnd +
				(framing.bodyKind === "content-length"
					? Math.min(framing.contentLength ?? 0, rest.length)
					: framing.bodyKind === "none"
						? 0
						: rest.length);

	return {
		kind,
		startLine,
		headers,
		finalEol,
		bodyRaw,
		bodyKind: framing.bodyKind,
		contentLength: framing.contentLength,
		headEnd: headEnd === -1 ? buf.length : headEnd,
		end: messageEnd,
		warnings,
		...start,
	};
}

/**
 * @param {Buffer} buf
 * @param {{ defaultBody?: "none" | "until-close" }} [opts]
 * @returns {import("./model.js").HttpHead}
 */
export function parseRequest(buf, opts = {}) {
	return parseHead(buf, "request", opts);
}

/**
 * @param {Buffer} buf
 * @returns {import("./model.js").HttpHead}
 */
export function parseResponse(buf) {
	return parseHead(buf, "response");
}

/**
 * End offset of a chunked body, or -1 when incomplete, -2 when malformed.
 * Lenient: allows uppercase hex, whitespace in the size line, LF-only chunk
 * terminators, and does not require the final CRLF after the last chunk.
 * @param {Buffer} buf
 * @returns {number}
 */
export function findChunkedEnd(buf) {
	let pos = 0;
	for (;;) {
		const lineEnd = buf.indexOf(0x0a, pos);
		if (lineEnd === -1) return -1;
		let sizeEnd = lineEnd;
		if (sizeEnd > pos && buf[sizeEnd - 1] === 0x0d) sizeEnd -= 1;
		const sizeText = buf.subarray(pos, sizeEnd).toString("latin1").trim();
		// Chunk extensions follow the size ("4;name=value"), not its digits.
		const sizePart = sizeText.split(";", 1)[0].trim();
		if (!/^[0-9a-fA-F]+$/.test(sizePart)) return -2;
		const size = Number.parseInt(sizePart, 16);
		pos = lineEnd + 1;
		if (size === 0) {
			for (;;) {
				const t = buf.indexOf(0x0a, pos);
				if (t === -1) return -1;
				const blank = t === pos || (t === pos + 1 && buf[pos] === 0x0d);
				pos = t + 1;
				if (blank) return pos;
			}
		}
		pos += size;
		if (pos >= buf.length) return -1;
		if (buf[pos] === 0x0d) pos += 1;
		if (pos < buf.length && buf[pos] === 0x0a) pos += 1;
	}
}

/**
 * Whether a parsed request carries all its body bytes in `received`.
 * @param {import("./model.js").HttpHead} req
 * @param {number} receivedLength - total bytes received for this message
 * @returns {boolean}
 */
export function requestComplete(req, receivedLength) {
	if (req.bodyKind === "content-length") {
		return receivedLength >= (req.contentLength ?? 0) + req.headEnd;
	}
	if (req.bodyKind === "chunked") {
		return findChunkedEnd(req.bodyRaw) >= 0;
	}
	return true;
}

/**
 * Whether a parsed response is complete in `receivedLength` bytes.
 * until-close responses only complete when the upstream closes.
 * @param {import("./model.js").HttpHead} res
 * @param {number} receivedLength
 * @param {boolean} upstreamClosed
 * @param {string} [requestMethod] - response body is suppressed for HEAD
 * @returns {boolean}
 */
export function responseComplete(
	res,
	receivedLength,
	upstreamClosed,
	requestMethod,
) {
	const status = res.statusCode ?? 0;
	// RFC 9110: HEAD, 1xx, 204 and 304 never carry a message body,
	// regardless of Content-Length or connection persistence.
	if (
		requestMethod === "HEAD" ||
		(status >= 100 && status < 200) ||
		status === 204 ||
		status === 304
	) {
		return true;
	}
	if (res.bodyKind === "content-length") {
		return receivedLength >= (res.contentLength ?? 0) + res.headEnd;
	}
	if (res.bodyKind === "chunked") {
		return findChunkedEnd(res.bodyRaw) >= 0;
	}
	return upstreamClosed;
}

/**
 * Resolves where to forward a request: absolute-form target wins, then the
 * Host header ("host" or "host:port"), defaulting the port to 80.
 * @param {import("./model.js").HttpHead} req
 * @returns {{ host: string, port: number, path: string } | null}
 */
export function resolveTarget(req) {
	if (req.target !== undefined) {
		const t = parseRequestTarget(req.target);
		if (t.absolute && t.host !== null && t.port !== null) {
			return { host: t.host, port: t.port, path: t.path };
		}
	}
	const hostHeader = findHeader(req.headers, "host");
	if (hostHeader !== null && hostHeader.length > 0) {
		const colon = hostHeader.lastIndexOf(":");
		if (colon !== -1 && /^\d+$/.test(hostHeader.slice(colon + 1))) {
			return {
				host: hostHeader.slice(0, colon),
				port: Number(hostHeader.slice(colon + 1)),
				path: req.target ?? "/",
			};
		}
		return { host: hostHeader, port: 80, path: req.target ?? "/" };
	}
	return null;
}
