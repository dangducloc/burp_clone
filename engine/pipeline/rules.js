import { RE2 } from "re2";
import { findHeadEnd } from "../http/parser.js";

/**
 * Match & Replace rule engine (M5, ADR-11): every regex on target data runs
 * on RE2 — linear time, no catastrophic backtracking. Byte-exactness is kept
 * via latin1 round-trips (1:1 byte mapping).
 *
 * Rule targets (schema `rule.target`):
 *   "request"  — the whole outgoing request (head + body)
 *   "response" — the whole incoming response (head + body)
 *   "header"   — head bytes only, both directions
 *   "body"     — body bytes only, both directions
 *
 * When a replacement changes the body length, the Content-Length header is
 * recalculated so framing stays valid for the receiver.
 */

/** Buffers bigger than this skip the rule engine (size cap before regex). */
export const RULE_MAX_BYTES = 1_000_000;

/**
 * @typedef {Object} MrrRule
 * @property {"request" | "response" | "header" | "body"} target
 * @property {string} regex
 * @property {string} replacement
 * @property {number} order_index
 * @property {0 | 1} enabled
 */

/**
 * True when a rule needs RE2-compilable validation at the API boundary.
 * @param {string} pattern
 * @returns {boolean}
 */
export function isValidRuleRegex(pattern) {
	try {
		new RE2(pattern);
		return true;
	} catch {
		return false;
	}
}

/**
 * @param {MrrRule} rule
 * @param {"request" | "response"} side
 * @returns {boolean}
 */
function appliesTo(rule, side) {
	return (
		rule.target === side || rule.target === "header" || rule.target === "body"
	);
}

/**
 * Recalculates the Content-Length header after a body change. Keeps the head
 * untouched when nothing moved.
 * @param {Buffer} buf - whole message
 * @returns {Buffer}
 */
function fixContentLength(buf) {
	const headEnd = findHeadEnd(buf);
	if (headEnd === -1) return buf;
	const head = buf.toString("latin1", 0, headEnd);
	const bodyLen = buf.length - headEnd;
	const re = new RE2(/Content-Length:\s*\d+/i, "");
	if (!re.test(head)) return buf;
	const fixed = head.replace(
		new RE2(/(Content-Length:)\s*\d+/gi, ""),
		`$1 ${bodyLen}`,
	);
	return Buffer.concat([Buffer.from(fixed, "latin1"), buf.subarray(headEnd)]);
}

/**
 * Applies one rule to the buffer; returns the (possibly) modified buffer.
 * @param {MrrRule} rule
 * @param {Buffer} buf
 * @returns {Buffer}
 */
function applyOne(rule, buf) {
	const headEnd = findHeadEnd(buf);
	const hasHead = headEnd !== -1;
	let start = 0;
	let end = buf.length;
	if (rule.target === "header") {
		if (!hasHead) return buf;
		end = headEnd;
	} else if (rule.target === "body") {
		if (!hasHead) return buf;
		start = headEnd;
	}
	if (end - start === 0 || end - start > RULE_MAX_BYTES) return buf;

	let re;
	try {
		re = new RE2(rule.regex, "g");
	} catch {
		return buf;
	}
	const slice = buf.toString("latin1", start, end);
	const replaced = slice.replace(re, rule.replacement);
	if (replaced === slice) return buf;

	const out = Buffer.concat([
		buf.subarray(0, start),
		Buffer.from(replaced, "latin1"),
		buf.subarray(end),
	]);
	return start === 0 && end === buf.length ? out : fixContentLength(out);
}

/**
 * Applies all enabled rules (in order_index order) that match the side.
 * `rules` may come straight from {@link import("../store/repo.js").listRules}.
 * @param {MrrRule[]} rules
 * @param {"request" | "response"} side
 * @param {Buffer} buf - whole message bytes
 * @returns {Buffer} the bytes to actually send
 */
export function applyRules(rules, side, buf) {
	const ordered = [...rules].sort((a, b) => a.order_index - b.order_index);
	let out = buf;
	for (const rule of ordered) {
		if (rule.enabled === 0) continue;
		if (!appliesTo(rule, side)) continue;
		out = applyOne(rule, out);
	}
	return out;
}

/**
 * @param {MrrRule[]} rules
 * @returns {boolean} true when at least one enabled rule applies to responses
 */
export function hasResponseRules(rules) {
	return rules.some(
		(r) =>
			r.enabled === 1 &&
			(r.target === "response" || r.target === "header" || r.target === "body"),
	);
}
