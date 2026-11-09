/**
 * Charset detection for the Render preview.
 *
 * The preview decodes the response bytes itself (the wire bytes stay the
 * source of truth), so it has to know which encoding the target used.
 * Precedence follows what a browser does: BOM, then the HTTP charset, then
 * a `<meta charset>` inside the document, then UTF-8.
 */

/** A charset label we are willing to hand to TextDecoder. */
const LABEL = /^[a-z0-9][a-z0-9_.:+-]{0,40}$/i;

/** How many bytes of the document are scanned for a charset declaration. */
const SNIFF_BYTES = 1024;

/**
 * @param {string | null | undefined} contentType
 * @returns {string | null}
 */
function charsetFromContentType(contentType) {
	if (contentType === null || contentType === undefined) return null;
	const m = /;\s*charset\s*=\s*"?([^";,\s]+)"?/i.exec(contentType);
	if (m === null) return null;
	const label = m[1].trim();
	return LABEL.test(label) ? label.toLowerCase() : null;
}

/**
 * @param {Buffer} bytes
 * @returns {string | null}
 */
function charsetFromBom(bytes) {
	if (
		bytes.length >= 3 &&
		bytes[0] === 0xef &&
		bytes[1] === 0xbb &&
		bytes[2] === 0xbf
	) {
		return "utf-8";
	}
	if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe)
		return "utf-16le";
	if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff)
		return "utf-16be";
	return null;
}

/**
 * @param {Buffer} bytes
 * @returns {string | null}
 */
function charsetFromMeta(bytes) {
	const head = bytes.subarray(0, SNIFF_BYTES).toString("latin1");
	const m = /<meta[^>]*charset\s*=\s*["']?\s*([a-z0-9_.:+-]+)/i.exec(head);
	if (m === null) return null;
	const label = m[1].trim().toLowerCase();
	return LABEL.test(label) ? label : null;
}

/**
 * Detects the charset of a response body.
 * @param {string | null | undefined} contentType - the response Content-Type
 * @param {Buffer} bytes - the decoded (de-chunked, de-encoded) body bytes
 * @returns {string} a charset label usable with TextDecoder
 */
export function detectCharset(contentType, bytes) {
	return (
		charsetFromBom(bytes) ??
		charsetFromContentType(contentType) ??
		charsetFromMeta(bytes) ??
		"utf-8"
	);
}

/**
 * Decodes bytes to a string using the detected charset. Invalid UTF-8 falls
 * back to windows-1252 (what browsers do) instead of throwing replacement
 * characters all over the preview.
 * @param {Buffer} bytes
 * @param {string} charset - a charset label
 * @returns {string}
 */
export function decodeBytes(bytes, charset) {
	try {
		return new TextDecoder(charset, { fatal: true }).decode(bytes);
	} catch {
		// unknown label or invalid byte sequence for the declared charset
	}
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		return new TextDecoder("windows-1252").decode(bytes);
	}
}
