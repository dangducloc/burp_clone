/**
 * Response matching for the Intruder (M9): the "grep" filter and the
 * baseline diff.
 *
 * Both run on RE2 (ADR-11): the pattern comes from the user, but it is
 * matched against response bytes, which are attacker-controlled. RE2 keeps
 * the match linear-time, so a pathological pattern cannot stall the pool.
 */

import { RE2 } from "re2";
import { findHeadEnd } from "../../http/parser.js";

/**
 * @typedef {Object} MatchResult
 * @property {boolean} matched - true when the pattern was found
 * @property {string | null} extracted - first capture group, when present
 */

/**
 * Compiles a match pattern. Returns null for an empty pattern (no filter).
 * @param {string} pattern
 * @returns {InstanceType<typeof RE2> | null}
 */
export function compileMatchPattern(pattern) {
	if (pattern === "") return null;
	try {
		return new RE2(pattern, "g");
	} catch {
		return null;
	}
}

/**
 * True when the pattern compiles as an RE2 regex.
 * @param {string} pattern
 * @returns {boolean}
 */
export function isValidMatchPattern(pattern) {
	if (pattern === "") return true;
	try {
		new RE2(pattern);
		return true;
	} catch {
		return false;
	}
}

/**
 * Splits a raw response into its head and body bytes.
 * @param {Buffer} resRaw
 * @returns {{ head: Buffer, body: Buffer }}
 */
export function splitResponse(resRaw) {
	const headEnd = findHeadEnd(resRaw);
	if (headEnd === -1) return { head: resRaw, body: Buffer.alloc(0) };
	return { head: resRaw.subarray(0, headEnd), body: resRaw.subarray(headEnd) };
}

/**
 * Runs the match pattern over a response.
 *
 * The pattern is applied to the **whole** raw response — status line, headers
 * and body — the same scope as Burp's "Grep - Match". Matching the head too
 * matters: a login form that answers "302 → /index.php" on success and
 * "302 → /login.php" on failure carries the signal in a header, and the body
 * is empty.
 *
 * The response is decoded as UTF-8 with replacement — binary payloads become
 * noise but stay searchable on ASCII substrings, the same convention the
 * flow text index uses.
 * @param {InstanceType<typeof RE2> | null} re - compiled pattern, null = no filter
 * @param {Buffer} resRaw - the complete response bytes
 * @returns {MatchResult}
 */
export function matchResponse(re, resRaw) {
	if (re === null) return { matched: false, extracted: null };
	const text = resRaw.toString("utf8");
	re.lastIndex = 0;
	const m = re.exec(text);
	if (m === null) return { matched: false, extracted: null };
	const group = m[1];
	return {
		matched: true,
		extracted: group === undefined ? null : group,
	};
}

/**
 * Computes the length difference against the baseline response.
 * @param {number | null} baselineLen - baseline body length, null = unknown
 * @param {number} resLen - this response's body length
 * @returns {number | null}
 */
export function baselineDiff(baselineLen, resLen) {
	if (baselineLen === null) return null;
	return resLen - baselineLen;
}
