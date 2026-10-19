import {
	brotliDecompressSync,
	gunzipSync,
	inflateRawSync,
	inflateSync,
} from "node:zlib";

/** Default cap for decoded bodies — guards against decompression bombs. */
export const DEFAULT_MAX_DECODED = 10 * 1024 * 1024;

/**
 * De-chunks a raw chunked body exactly as stored on the wire (framing
 * included). Lenient: allows uppercase hex, chunk extensions, and mixed EOLs.
 * @param {Buffer} raw
 * @returns {{ body: Buffer, complete: boolean, malformed: boolean }}
 */
export function unchunk(raw) {
	/** @type {Buffer[]} */
	const parts = [];
	let pos = 0;
	let complete = false;
	let malformed = false;
	for (;;) {
		const lineEnd = raw.indexOf(0x0a, pos);
		if (lineEnd === -1) break;
		let sizeEnd = lineEnd;
		if (sizeEnd > pos && raw[sizeEnd - 1] === 0x0d) sizeEnd -= 1;
		const sizeText = raw.subarray(pos, sizeEnd).toString("latin1").trim();
		// strip chunk extensions ("1a;name=value")
		const semi = sizeText.indexOf(";");
		const sizePart = semi === -1 ? sizeText : sizeText.slice(0, semi);
		if (!/^[0-9a-fA-F]+$/.test(sizePart)) {
			malformed = true;
			break;
		}
		const size = Number.parseInt(sizePart, 16);
		pos = lineEnd + 1;
		if (size === 0) {
			complete = true;
			break;
		}
		const end = pos + size;
		if (end > raw.length) {
			pos = raw.length;
			break;
		}
		parts.push(raw.subarray(pos, end));
		pos = end;
		if (raw[pos] === 0x0d) pos += 1;
		if (pos < raw.length && raw[pos] === 0x0a) pos += 1;
	}
	return { body: Buffer.concat(parts), complete, malformed };
}

/**
 * Decodes a body per its Content-Encoding. Raw bytes stay the source of
 * truth; decoding is a view. The output cap prevents decompression bombs
 * (PLAN: zlib with maxOutputLength, configurable).
 * @param {Buffer | null} raw
 * @param {string | null} contentEncoding
 * @param {{ maxOutputLength?: number }} [opts]
 * @returns {{ body: Buffer | null, truncated: boolean, error: string | null }}
 */
export function decodeContent(raw, contentEncoding, opts = {}) {
	if (raw === null || raw.length === 0) {
		return { body: raw, truncated: false, error: null };
	}
	const encoding = (contentEncoding ?? "").toLowerCase().trim();
	const maxOutputLength = opts.maxOutputLength ?? DEFAULT_MAX_DECODED;
	/** @param {Buffer} body */
	const ok = (body) => ({ body, truncated: false, error: null });
	try {
		switch (encoding) {
			case "":
			case "identity":
				return ok(raw);
			case "gzip":
			case "x-gzip":
				return ok(gunzipSync(raw, { maxOutputLength }));
			case "deflate":
				// some servers send raw deflate without the zlib header
				try {
					return ok(inflateSync(raw, { maxOutputLength }));
				} catch {
					return ok(inflateRawSync(raw, { maxOutputLength }));
				}
			case "br":
				return ok(brotliDecompressSync(raw, { maxOutputLength }));
			default:
				return { body: null, truncated: false, error: "unsupported-encoding" };
		}
	} catch (e) {
		const code = /** @type {{ code?: string }} */ (e).code ?? "";
		const message = e instanceof Error ? e.message : String(e);
		const truncated =
			code === "ERR_BUFFER_TOO_LARGE" ||
			/too large|output length/i.test(message);
		return {
			body: null,
			truncated,
			error: truncated ? "max-output-length" : "corrupt-encoded-body",
		};
	}
}
