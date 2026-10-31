/**
 * Macro tokens (M10): extraction from a response and substitution into a
 * request.
 *
 * A macro captures named tokens from a response and the captured tokens are
 * substituted into other requests through `{{name}}` placeholders:
 *
 *   GET /login HTTP/1.1        extraction: csrf = name="csrf" value="([^"]+)"
 *   Host: lab
 *
 *   POST /submit HTTP/1.1      the placeholder {{csrf}} is replaced with the
 *   Host: lab                   captured value before the request is sent
 *
 * Both directions run on RE2 (ADR-11): the pattern comes from the user and
 * is matched against response bytes, which are attacker-controlled.
 *
 * The placeholder syntax is ASCII and deliberately boring: `{{name}}` with a
 * name of letters, digits, `_`, `-` and `.`. The substitution happens on the
 * raw bytes as latin1, so a request stays byte-exact (ADR-2) — the only
 * bytes that change are the placeholder and the Content-Length that has to
 * follow a changed body length.
 */

import { RE2 } from "re2";
import { findHeadEnd } from "../../http/parser.js";
import { syncContentLength } from "../../http/serializer.js";

/** Token names are short ASCII identifiers. */
export const TOKEN_NAME_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;

/** The placeholder syntax: `{{name}}`. */
const PLACEHOLDER_RE = /\{\{([A-Za-z0-9_.-]{1,64})\}\}/g;

/**
 * @typedef {Object} ExtractionRule
 * @property {string} name - the token name
 * @property {string} pattern - RE2 pattern; capture group 1 is the value
 */

/**
 * @typedef {Object} ExtractionResult
 * @property {Record<string, string>} tokens - the captured values
 * @property {string[]} missing - rules that did not match
 */

/**
 * True when the pattern compiles as an RE2 regex.
 * @param {string} pattern
 * @returns {boolean}
 */
export function isValidExtractionPattern(pattern) {
	try {
		new RE2(pattern);
		return true;
	} catch {
		return false;
	}
}

/**
 * Lists the placeholder names used in a request, in order of appearance and
 * without duplicates.
 * @param {Buffer} raw
 * @returns {string[]}
 */
export function findPlaceholders(raw) {
	const text = raw.toString("latin1");
	/** @type {string[]} */
	const names = [];
	for (const match of text.matchAll(PLACEHOLDER_RE)) {
		const name = match[1];
		if (name !== undefined && !names.includes(name)) names.push(name);
	}
	return names;
}

/**
 * Substitutes the tokens into a request.
 *
 * A placeholder without a token is left untouched and reported in `missing`,
 * so the caller can refuse to send a request that still carries a
 * placeholder. Nothing else changes: a request without placeholders comes
 * back byte-for-byte identical. When the substitution changed the body
 * length, Content-Length is re-synced (a message framed with
 * Transfer-Encoding is left alone, like everywhere else in the engine) —
 * a stale length would make the origin wait for bytes that never arrive.
 * @param {Buffer} raw
 * @param {Record<string, string>} tokens
 * @returns {{ raw: Buffer, missing: string[], used: string[] }}
 */
export function substituteTokens(raw, tokens) {
	const text = raw.toString("latin1");
	/** @type {string[]} */
	const missing = [];
	/** @type {string[]} */
	const used = [];
	const out = text.replace(PLACEHOLDER_RE, (whole, rawName) => {
		const name = String(rawName);
		const value = tokens[name];
		if (value === undefined) {
			if (!missing.includes(name)) missing.push(name);
			return whole;
		}
		if (!used.includes(name)) used.push(name);
		return value;
	});
	if (used.length === 0) return { raw, missing, used };
	const replaced = Buffer.from(out, "latin1");
	const beforeBody = raw.length - headEndOf(raw);
	const afterBody = replaced.length - headEndOf(replaced);
	const bodyChanged = beforeBody !== afterBody;
	return {
		raw: bodyChanged ? syncContentLength(replaced) : replaced,
		missing,
		used,
	};
}

/**
 * The offset just past the head terminator, or the message length when the
 * head is not terminated.
 * @param {Buffer} buf
 * @returns {number}
 */
function headEndOf(buf) {
	const end = findHeadEnd(buf);
	return end === -1 ? buf.length : end;
}

/**
 * Captures the tokens from a response.
 *
 * The pattern is applied to the whole response (status line, headers, body),
 * like Burp's extraction rules. Capture group 1 becomes the value; without a
 * group the whole match is used.
 * @param {ExtractionRule[]} extractions
 * @param {Buffer} resRaw
 * @returns {ExtractionResult}
 */
export function extractTokens(extractions, resRaw) {
	const text = resRaw.toString("latin1");
	/** @type {Record<string, string>} */
	const tokens = {};
	/** @type {string[]} */
	const missing = [];
	for (const rule of extractions) {
		/** @type {InstanceType<typeof RE2> | null} */
		let re = null;
		try {
			re = new RE2(rule.pattern);
		} catch {
			re = null;
		}
		if (re === null) {
			missing.push(rule.name);
			continue;
		}
		const match = re.exec(text);
		if (match === null) {
			missing.push(rule.name);
			continue;
		}
		const group = match[1];
		tokens[rule.name] = group === undefined ? match[0] : group;
	}
	return { tokens, missing };
}
