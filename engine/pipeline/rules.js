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
 *   "ws_client_to_server" — WebSocket message payload, client → server
 *   "ws_server_to_client" — WebSocket message payload, server → client
 *
 * When a replacement changes the body length, the Content-Length header is
 * recalculated so framing stays valid for the receiver.
 *
 * A rule can never break the head framing: RE2's "." matches the CR of a
 * CRLF terminator, so a pattern like `User-Agent: .*` would otherwise leave
 * bare LFs behind and strict servers would answer 400.
 */

/** Buffers bigger than this skip the rule engine (size cap before regex). */
export const RULE_MAX_BYTES = 1_000_000;

/**
 * @typedef {Object} MrrRule
 * @property {"request" | "response" | "header" | "body" | "ws_client_to_server" | "ws_server_to_client"} target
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
export function appliesTo(rule, side) {
	return (
		rule.target === side || rule.target === "header" || rule.target === "body"
	);
}

/**
 * Runs one rule against a plain byte slice — no head framing logic and no
 * Content-Length fixup. Used by the chunked reframing path (framing.js),
 * where framing is split from payload and re-encoded separately.
 * @param {MrrRule} rule
 * @param {Buffer} slice
 * @returns {Buffer}
 */
export function applyRuleToSlice(rule, slice) {
	if (slice.length === 0 || slice.length > RULE_MAX_BYTES) return slice;
	let re;
	try {
		re = new RE2(rule.regex, "g");
	} catch {
		return slice;
	}
	const text = slice.toString("latin1");
	const replaced = text.replace(re, rule.replacement);
	if (replaced === text) return slice;
	return Buffer.from(replaced, "latin1");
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
 * Length of the head part of a message text: everything up to and including
 * the first blank line. A blank line can be written with any mix of CR/LF,
 * because a rule may have eaten a CR.
 * @param {string} text
 * @returns {number}
 */
function headLengthOf(text) {
	const m = /\r?\n\r?\n/.exec(text);
	return m === null ? text.length : m.index + m[0].length;
}

/**
 * Restores CRLF framing in a head.
 *
 * RE2's "." excludes only LF, so a pattern like `User-Agent: .*` also matches
 * the CR of the CRLF terminator: the replacement drops it and leaves a bare
 * LF, which strict servers answer with 400. Every lone LF in the head becomes
 * CRLF again, so a rule can never break the framing.
 * @param {string} head
 * @returns {string}
 */
function repairHeadFraming(head) {
	return head.replace(/\r?\n/g, "\r\n");
}

/**
 * Applies one rule to the buffer; returns the (possibly) modified buffer.
 * (Exported for the chunked reframing path in ./framing.js.)
 * @param {MrrRule} rule
 * @param {Buffer} buf
 * @returns {Buffer}
 */
export function applyOne(rule, buf) {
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

	let fixed = replaced;
	if (rule.target === "header" || rule.target === "request") {
		// a rule may have eaten the CR of a CRLF terminator — put it back
		const head = slice.slice(0, headLengthOf(slice));
		if (head.includes("\r\n")) {
			const headEnd = headLengthOf(fixed);
			fixed = repairHeadFraming(fixed.slice(0, headEnd)) + fixed.slice(headEnd);
		}
	}

	const out = Buffer.concat([
		buf.subarray(0, start),
		Buffer.from(fixed, "latin1"),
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

/** The rule.target values that target WebSocket message payloads. */
export const WS_RULE_TARGETS = ["ws_client_to_server", "ws_server_to_client"];

/**
 * @param {"client_to_server" | "server_to_client"} direction
 * @returns {"ws_client_to_server" | "ws_server_to_client"}
 */
export function wsRuleTarget(direction) {
	return direction === "client_to_server"
		? "ws_client_to_server"
		: "ws_server_to_client";
}

/**
 * True when at least one enabled rule targets WebSocket payloads in either
 * direction (or in the given direction).
 * @param {MrrRule[]} rules
 * @param {"client_to_server" | "server_to_client"} [direction]
 * @returns {boolean}
 */
export function hasWsRules(rules, direction) {
	return rules.some(
		(r) =>
			r.enabled === 1 &&
			(direction === undefined
				? WS_RULE_TARGETS.includes(r.target)
				: r.target === wsRuleTarget(direction)),
	);
}

/**
 * Runs the enabled WebSocket rules for one direction against a message
 * payload. Same RE2 engine and cap as HTTP rules; message-level only (no
 * head framing, no Content-Length fixup).
 * @param {MrrRule[]} rules
 * @param {"client_to_server" | "server_to_client"} direction
 * @param {Buffer} payload
 * @returns {Buffer}
 */
export function applyWsRules(rules, direction, payload) {
	const target = wsRuleTarget(direction);
	const ordered = [...rules].sort((a, b) => a.order_index - b.order_index);
	let out = payload;
	for (const rule of ordered) {
		if (rule.enabled === 0 || rule.target !== target) continue;
		out = applyRuleToSlice(rule, out);
	}
	return out;
}
