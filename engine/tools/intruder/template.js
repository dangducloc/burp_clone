/**
 * Intruder templates (M9).
 *
 * A template is the raw request bytes the user wants to attack, with one or
 * more payload positions marked by the section-sign byte 0xA7 ('§' in
 * latin1). The bytes between two markers are the position's literal text;
 * when a payload is substituted, that range is replaced byte-for-byte.
 *
 *   POST /login HTTP/1.1\r\nHost: lab\r\n\r\nuser=admin&pass=§secret§
 *
 * The marker byte was chosen because it is a single byte in latin1, so the
 * whole template stays byte-exact (ADR-2): the raw bytes are the truth and
 * the markers are just an overlay on them.
 */

import { syncContentLength } from "../../http/serializer.js";

/** The marker byte: 0xA7, '§' in latin1. */
export const MARKER_BYTE = 0xa7;

/** The marker as a single-character latin1 string. */
export const MARKER = "§";

/**
 * @typedef {Object} TemplatePosition
 * @property {number} index - position index, 0-based, in template order
 * @property {number} start - byte offset of the opening marker
 * @property {number} end - byte offset of the closing marker
 * @property {string} text - the literal text between the markers
 */

/**
 * @typedef {Object} ParsedTemplate
 * @property {Buffer} raw - the original template bytes
 * @property {TemplatePosition[]} positions - payload positions, in order
 */

/**
 * Thrown when a template cannot be parsed (unbalanced markers).
 */
export class TemplateError extends Error {
	/**
	 * @param {string} message
	 */
	constructor(message) {
		super(message);
		this.name = "TemplateError";
	}
}

/**
 * Parses a template and locates its payload positions.
 *
 * Markers must be balanced: an odd number of them is a hard error rather
 * than a guess — sending a half-substituted request is worse than refusing
 * to start.
 * @param {Buffer} raw - template bytes
 * @returns {ParsedTemplate}
 */
export function parseTemplate(raw) {
	const text = raw.toString("latin1");
	/** @type {number[]} */
	const marks = [];
	for (let i = 0; i < text.length; i++) {
		if (text.charCodeAt(i) === MARKER_BYTE) marks.push(i);
	}
	if (marks.length % 2 !== 0) {
		throw new TemplateError(
			`unbalanced payload markers: found ${marks.length}, expected an even number`,
		);
	}
	/** @type {TemplatePosition[]} */
	const positions = [];
	for (let p = 0; p < marks.length; p += 2) {
		const start = /** @type {number} */ (marks[p]);
		const end = /** @type {number} */ (marks[p + 1]);
		positions.push({
			index: p / 2,
			start,
			end,
			text: text.slice(start + 1, end),
		});
	}
	return { raw, positions };
}

/**
 * Renders a template with one payload per position.
 *
 * `values` is indexed by position. A missing entry keeps the position's
 * literal text — that is what Sniper does with the positions it is not
 * currently attacking.
 *
 * The rendered request is re-framed: a payload usually changes the body
 * length, so the Content-Length header is recomputed (and added when the
 * template has a body but no such header). Without that the origin server
 * waits for bytes that never arrive and the request hangs.
 * @param {ParsedTemplate} parsed
 * @param {Array<string | undefined>} values
 * @returns {Buffer} the request bytes to send
 */
export function renderTemplate(parsed, values) {
	const text = parsed.raw.toString("latin1");
	/** @type {string[]} */
	const chunks = [];
	let cursor = 0;
	for (const pos of parsed.positions) {
		chunks.push(text.slice(cursor, pos.start));
		const value = values[pos.index];
		chunks.push(value === undefined ? pos.text : value);
		cursor = pos.end + 1;
	}
	chunks.push(text.slice(cursor));
	return syncContentLength(Buffer.from(chunks.join(""), "latin1"), {
		addIfMissing: true,
	});
}
