import { gunzipSync, gzipSync } from "node:zlib";
import { DEFAULT_MAX_DECODED } from "../http/decode.js";

/**
 * Decoder ops (M6): base64/hex/url/html/gzip transforms plus JWT decoding.
 * All input arrives as raw bytes (ADR-2); output leaves as raw bytes. JWT
 * decode additionally returns the parsed header/payload as JSON.
 *
 * Nothing here performs network I/O or touches the DB; every consumer
 * (REST, MCP) calls the exact same ops.
 */

/**
 * @typedef {"base64" | "hex" | "url" | "html" | "gzip" | "jwt"} DecoderOp
 * @typedef {"encode" | "decode"} DecoderDirection
 */

/** @type {DecoderOp[]} */
export const DECODER_OPS = ["base64", "hex", "url", "html", "gzip", "jwt"];

/** @type {DecoderDirection[]} */
export const DECODER_DIRECTIONS = ["encode", "decode"];

/** The named HTML entities worth round-tripping by hand. */
const HTML_NAMED = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
};

/** Literal ampersand, built at runtime so the source stays free of raw entities. */
const AMP = String.fromCharCode(38);

/**
 * @param {string} text
 * @returns {string}
 */
function htmlEncode(text) {
	return text
		.replace(/&/g, `${AMP}amp;`)
		.replace(/</g, `${AMP}lt;`)
		.replace(/>/g, `${AMP}gt;`)
		.replace(/"/g, `${AMP}quot;`)
		.replace(/'/g, `${AMP}apos;`);
}

/**
 * Decodes named and numeric entities. Lenient: unknown names are left as-is.
 * @param {string} text
 * @returns {string}
 */
function htmlDecode(text) {
	return text.replace(
		/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g,
		(match, body) => {
			if (body.startsWith("#x") || body.startsWith("#X")) {
				const code = Number.parseInt(body.slice(2), 16);
				return Number.isNaN(code) ? match : String.fromCodePoint(code);
			}
			if (body.startsWith("#")) {
				const code = Number.parseInt(body.slice(1), 10);
				return Number.isNaN(code) ? match : String.fromCodePoint(code);
			}
			const named = /** @type {Record<string, string>} */ (HTML_NAMED)[
				body.toLowerCase()
			];
			return named ?? match;
		},
	);
}

/**
 * Decodes a JWT's three dot-separated segments. No signature verification —
 * the decoder is a reading tool; verification belongs to the analyst.
 * @param {string} token
 * @returns {{ header: unknown, payload: unknown, signature_b64: string | null, warnings: string[] }}
 */
export function decodeJwt(token) {
	/** @type {string[]} */
	const warnings = [];
	const parts = token.trim().split(".");
	if (parts.length < 2 || parts.length > 3) {
		throw new Error("a JWT has 2 or 3 dot-separated segments");
	}
	/** @param {string} seg */
	const decodeSegment = (seg) => {
		const b64 = seg.replace(/-/g, "+").replace(/_/g, "/");
		const buf = Buffer.from(b64, "base64");
		const text = buf.toString("utf8");
		try {
			return JSON.parse(text);
		} catch {
			warnings.push("segment is not valid JSON");
			return text;
		}
	};
	const header = decodeSegment(parts[0]);
	const payload = decodeSegment(parts[1]);
	const signature =
		parts.length === 3 && parts[2] !== ""
			? Buffer.from(
					parts[2].replace(/-/g, "+").replace(/_/g, "/"),
					"base64",
				).toString("base64")
			: null;
	return { header, payload, signature_b64: signature, warnings };
}

/**
 * Applies one decoder transform.
 * @param {DecoderOp} op
 * @param {DecoderDirection} direction
 * @param {Buffer} input
 * @returns {{ output: Buffer, json: unknown | null }} json is set for jwt decode
 */
export function transform(op, direction, input) {
	const text = input.toString("utf8");
	switch (`${op}:${direction}`) {
		case "base64:encode":
			return {
				output: Buffer.from(input.toString("base64"), "utf8"),
				json: null,
			};
		case "base64:decode": {
			const cleaned = text.replace(/\s+/g, "");
			if (!/^[A-Za-z0-9+/=_-]*$/.test(cleaned) || cleaned === "") {
				throw new Error("input is not base64");
			}
			return { output: Buffer.from(cleaned, "base64"), json: null };
		}
		case "hex:encode":
			return { output: Buffer.from(input.toString("hex"), "utf8"), json: null };
		case "hex:decode": {
			const cleaned = text.replace(/0x/gi, "").replace(/[\s,]+/g, "");
			if (cleaned.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(cleaned)) {
				throw new Error("input is not hex");
			}
			return { output: Buffer.from(cleaned, "hex"), json: null };
		}
		case "url:encode":
			return {
				output: Buffer.from(encodeURIComponent(text), "utf8"),
				json: null,
			};
		case "url:decode":
			try {
				return {
					output: Buffer.from(
						decodeURIComponent(text.replace(/\+/g, " ")),
						"utf8",
					),
					json: null,
				};
			} catch {
				throw new Error("input is not valid percent-encoding");
			}
		case "html:encode":
			return { output: Buffer.from(htmlEncode(text), "utf8"), json: null };
		case "html:decode":
			return { output: Buffer.from(htmlDecode(text), "utf8"), json: null };
		case "gzip:encode":
			return { output: gzipSync(input), json: null };
		case "gzip:decode":
			try {
				return {
					output: gunzipSync(input, {
						maxOutputLength: DEFAULT_MAX_DECODED,
					}),
					json: null,
				};
			} catch {
				throw new Error("input is not gzip data");
			}
		case "jwt:decode": {
			const decoded = decodeJwt(text);
			return {
				output: Buffer.from(
					JSON.stringify(
						{
							header: decoded.header,
							payload: decoded.payload,
							signature_b64: decoded.signature_b64,
							warnings: decoded.warnings,
						},
						null,
						2,
					),
					"utf8",
				),
				json: { header: decoded.header, payload: decoded.payload },
			};
		}
		default:
			throw new Error(`op ${op} does not support ${direction}`);
	}
}
