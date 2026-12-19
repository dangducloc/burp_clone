// Chunked-framing-aware Match & Replace (Phase 3 Stage 0.1, I-15). Split out
// of rules.js so no file crosses the 400-line rule.
//
// The legacy rule engine rewrote whole-message bytes and "fixed" only
// Content-Length — which silently corrupts Transfer-Encoding: chunked
// messages (ENG18 BC-01): a body replacement desynchronises chunk sizes and
// the receiver reads framing bytes as payload. This module makes the
// transformation safe or refuses it:
//
//   - body-scoped rules operate on the dechunked payload only
//     (Content-Encoding is NOT decoded implicitly — rules see encoded bytes);
//   - chunked framing is re-encoded canonically after a payload change;
//   - trailers survive; chunk extensions survive only when chunk boundaries
//     are unchanged (boundary-safe), otherwise they are dropped;
//   - whole-message `request`/`response` rules that would rewrite bytes of a
//     chunked message, and unsupported Transfer-Encoding (codings beyond
//     chunked, chunked + Content-Length, duplicate TE headers), are refused
//     `rule-framing-unsupported` before a socket opens;
//   - for HTTP/2 (transport "h2") chunked framing never exists: a rule that
//     would introduce it is refused; body rules operate on DATA payload
//     bytes (the bridge re-encodes frames itself).
//
// When every rule is a no-op the message passes through byte-exactly — a
// refusal never blocks traffic the rules would not have touched anyway.

import { findHeadEnd } from "../http/parser.js";
import { appliesTo, applyOne, applyRuleToSlice } from "./rules.js";

/** Refusal reason code for framing the rule engine cannot rewrite safely. */
export const RULE_FRAMING_REFUSAL = "rule-framing-unsupported";

const CRLF = Buffer.from("\r\n", "latin1");

/**
 * @typedef {Object} RuledMessage
 * @property {Buffer} bytes - bytes to put on the wire (== input when untouched)
 * @property {"raw" | "reconstructed"} fidelity - reconstructed when chunked
 *   framing was re-encoded (stored raw bytes stay original)
 * @property {string | null} refused - refusal reason code, null when OK
 */

/**
 * @typedef {Object} ChunkPart
 * @property {number} size - data size in bytes
 * @property {string | null} ext - raw chunk extension text after ";" or null
 */

/**
 * @typedef {Object} ChunkedSplit
 * @property {Buffer} payload - dechunked data bytes
 * @property {ChunkPart[]} chunks - original chunk boundaries in wire order
 * @property {Buffer} trailers - raw trailer block including the final blank
 *   line (exactly `"\r\n"` / `"\n"` when there are no trailers)
 * @property {boolean} complete
 * @property {boolean} malformed
 */

/**
 * Splits a chunked body into payload, chunk boundaries (with extensions) and
 * the raw trailer block. Lenient about hex case, extensions and EOL style;
 * strict about the EOL after each chunk's data (without it the framing
 * cannot be re-encoded faithfully).
 * @param {Buffer} raw
 * @returns {ChunkedSplit}
 */
export function splitChunked(raw) {
	/** @type {ChunkPart[]} */
	const chunks = [];
	/** @type {Buffer[]} */
	const parts = [];
	let pos = 0;
	/** @type {() => ChunkedSplit} */
	const incomplete = () => ({
		payload: Buffer.concat(parts),
		chunks,
		trailers: Buffer.alloc(0),
		complete: false,
		malformed: false,
	});
	/** @type {() => ChunkedSplit} */
	const malformed = () => ({
		payload: Buffer.concat(parts),
		chunks,
		trailers: Buffer.alloc(0),
		complete: false,
		malformed: true,
	});
	for (;;) {
		const lineEnd = raw.indexOf(0x0a, pos);
		if (lineEnd === -1) return incomplete();
		let sizeEnd = lineEnd;
		if (sizeEnd > pos && raw[sizeEnd - 1] === 0x0d) sizeEnd -= 1;
		const sizeText = raw.subarray(pos, sizeEnd).toString("latin1").trim();
		const semi = sizeText.indexOf(";");
		const sizePart = (semi === -1 ? sizeText : sizeText.slice(0, semi)).trim();
		if (!/^[0-9a-fA-F]+$/.test(sizePart)) return malformed();
		const size = Number.parseInt(sizePart, 16);
		const ext = semi === -1 ? null : sizeText.slice(semi + 1);
		pos = lineEnd + 1;
		if (size === 0) {
			const rest = raw.subarray(pos);
			const end = trailerEnd(rest);
			if (end === -1) return incomplete();
			return {
				payload: Buffer.concat(parts),
				chunks,
				trailers: rest.subarray(0, end),
				complete: true,
				malformed: false,
			};
		}
		const end = pos + size;
		if (end > raw.length) return incomplete();
		chunks.push({ size, ext });
		parts.push(raw.subarray(pos, end));
		pos = end;
		if (raw[pos] === 0x0d) pos += 1;
		if (pos >= raw.length || raw[pos] !== 0x0a) return malformed();
		pos += 1;
	}
}

/**
 * Bytes consumed by the trailer section: the blank line that closes it.
 * An empty trailer block is a bare `"\r\n"` / `"\n"` (there is no preceding
 * line inside the remainder, so findHeadEnd cannot see it).
 * @param {Buffer} rest - bytes after the terminating `0` size line
 * @returns {number} -1 when the trailer block is incomplete
 */
function trailerEnd(rest) {
	if (rest.length === 1 && rest[0] === 0x0a) return 1;
	if (rest.length === 2 && rest[0] === 0x0d && rest[1] === 0x0a) return 2;
	return findHeadEnd(rest);
}

/**
 * Scans the head for Transfer-Encoding / Content-Length framing.
 * @param {Buffer} buf
 * @returns {{ headEnd: number, chunked: boolean, unsupported: boolean } | null}
 *   null when the head terminator is missing
 */
function scanFraming(buf) {
	const headEnd = findHeadEnd(buf);
	if (headEnd === -1) return null;
	const head = buf.toString("latin1", 0, headEnd);
	const lines = head.split(/\r?\n/);
	let teHeaders = 0;
	let chunked = false;
	let unsupported = false;
	let hasContentLength = false;
	for (let i = 1; i < lines.length; i++) {
		const line = lines[i];
		if (line === "") break; // the blank line closes the header section
		const colon = line.indexOf(":");
		if (colon === -1) continue;
		const name = line.slice(0, colon).trim().toLowerCase();
		const value = line.slice(colon + 1).trim();
		if (name === "transfer-encoding") {
			teHeaders += 1;
			for (const coding of value.split(",")) {
				const c = coding.trim().toLowerCase();
				if (c === "chunked") chunked = true;
				else if (c !== "" && c !== "identity") unsupported = true;
			}
		} else if (name === "content-length") {
			hasContentLength = true;
		}
	}
	return {
		headEnd,
		chunked,
		// a second TE header is a smuggling vector; chunked + Content-Length
		// is contradictory framing; codings beyond chunked cannot be reframed
		unsupported: unsupported || teHeaders > 1 || (chunked && hasContentLength),
	};
}

/**
 * Legacy sequential application (no framing awareness).
 * @param {import("./rules.js").MrrRule[]} ordered - enabled, side-filtered, sorted
 * @param {Buffer} buf
 * @returns {Buffer}
 */
function legacyApply(ordered, buf) {
	let out = buf;
	for (const rule of ordered) out = applyOne(rule, out);
	return out;
}

/**
 * Passthrough when the rules change nothing; refusal otherwise. The refused
 * result keeps `bytes` at the untouched input — callers never forward it.
 * @param {import("./rules.js").MrrRule[]} ordered
 * @param {Buffer} buf
 * @returns {RuledMessage}
 */
function refuseIfChanged(ordered, buf) {
	const out = legacyApply(ordered, buf);
	if (out.equals(buf)) {
		return { bytes: buf, fidelity: "raw", refused: null };
	}
	return { bytes: buf, fidelity: "raw", refused: RULE_FRAMING_REFUSAL };
}

/**
 * Re-encodes the chunked body with the ORIGINAL chunk boundaries (and
 * extensions) — only valid when the payload length is unchanged, which is
 * exactly when boundaries stay boundary-safe.
 * @param {Buffer} payload
 * @param {ChunkPart[]} chunks
 * @param {Buffer} trailers
 * @returns {Buffer}
 */
function reencodeBoundarySafe(payload, chunks, trailers) {
	const parts = [];
	let pos = 0;
	for (const c of chunks) {
		const ext = c.ext === null ? "" : `;${c.ext}`;
		parts.push(Buffer.from(`${c.size.toString(16)}${ext}\r\n`, "latin1"));
		parts.push(payload.subarray(pos, pos + c.size));
		parts.push(CRLF);
		pos += c.size;
	}
	parts.push(Buffer.from("0\r\n", "latin1"));
	parts.push(trailers);
	return Buffer.concat(parts);
}

/**
 * Re-encodes the chunked body canonically after a payload length change:
 * one data chunk (lowercase hex size), extensions dropped, the trailer block
 * preserved byte-exactly.
 * @param {Buffer} payload
 * @param {Buffer} trailers
 * @returns {Buffer}
 */
function reencodeCanonical(payload, trailers) {
	if (payload.length === 0) {
		return Buffer.concat([Buffer.from("0\r\n", "latin1"), trailers]);
	}
	return Buffer.concat([
		Buffer.from(`${payload.length.toString(16)}\r\n`, "latin1"),
		payload,
		CRLF,
		Buffer.from("0\r\n", "latin1"),
		trailers,
	]);
}

/**
 * The chunked-reframing path: header rules touch the head, body rules touch
 * the dechunked payload, whole-message rules refuse on any change.
 * @param {import("./rules.js").MrrRule[]} ordered
 * @param {Buffer} buf
 * @param {{ headEnd: number }} fr
 * @returns {RuledMessage}
 */
function reframe(ordered, buf, fr) {
	const head = buf.subarray(0, fr.headEnd);
	const split = splitChunked(buf.subarray(fr.headEnd));
	if (!split.complete || split.malformed) {
		// framing we cannot take apart cannot be rewritten safely
		return refuseIfChanged(ordered, buf);
	}
	/** @type {string | null} */
	let refused = null;
	let headOut = head;
	let payload = split.payload;
	let payloadChanged = false;
	for (const rule of ordered) {
		if (rule.target === "header") {
			const next = applyOne(rule, headOut);
			if (!next.equals(headOut)) headOut = next;
		} else if (rule.target === "body") {
			const next = applyRuleToSlice(rule, payload);
			if (!next.equals(payload)) {
				payload = next;
				payloadChanged = true;
			}
		} else {
			// whole-message rule: rewriting bytes of a chunked message would
			// rewrite chunk framing — refused before a socket opens (I-15)
			const trial = applyOne(rule, buf);
			if (!trial.equals(buf)) {
				refused = RULE_FRAMING_REFUSAL;
				break;
			}
		}
	}
	if (refused !== null) {
		return { bytes: buf, fidelity: "raw", refused };
	}
	// a header rule must not change the framing class: re-scan the edited
	// head so a rule cannot delete the TE header or inject an unsupported one
	const afterHead = scanFraming(headOut);
	if (afterHead === null || !afterHead.chunked || afterHead.unsupported) {
		return { bytes: buf, fidelity: "raw", refused: RULE_FRAMING_REFUSAL };
	}
	if (!payloadChanged && headOut.equals(head)) {
		return { bytes: buf, fidelity: "raw", refused: null };
	}
	const bodyOut = payloadChanged
		? payload.length === split.payload.length
			? reencodeBoundarySafe(payload, split.chunks, split.trailers)
			: reencodeCanonical(payload, split.trailers)
		: buf.subarray(fr.headEnd);
	return {
		bytes: Buffer.concat([headOut, bodyOut]),
		fidelity: payloadChanged ? "reconstructed" : "raw",
		refused: null,
	};
}

/**
 * Applies all enabled rules (in order_index order) that match the side, with
 * chunked-framing awareness. `rules` may come straight from
 * {@link import("../store/repo.js").listRules}.
 * @param {import("./rules.js").MrrRule[]} rules
 * @param {"request" | "response"} side
 * @param {Buffer} buf - whole message bytes
 * @param {{ transport?: "h1" | "h2" }} [opts]
 * @returns {RuledMessage}
 */
export function applyRulesFraming(rules, side, buf, opts = {}) {
	const transport = opts.transport ?? "h1";
	const ordered = [...rules]
		.filter((r) => r.enabled === 1 && appliesTo(r, side))
		.sort((a, b) => a.order_index - b.order_index);
	if (ordered.length === 0) {
		return { bytes: buf, fidelity: "raw", refused: null };
	}
	const fr = scanFraming(buf);
	if (fr === null) {
		// no head terminator: legacy whole-buffer behavior (the sender's
		// InvalidRequestError guard handles undeliverable input elsewhere)
		return { bytes: legacyApply(ordered, buf), fidelity: "raw", refused: null };
	}
	if (fr.chunked) {
		// h2 never carries chunked framing; unsupported TE combos and
		// malformed chunked bodies cannot be reframed — refuse changes
		if (transport === "h2" || fr.unsupported) {
			return refuseIfChanged(ordered, buf);
		}
		return reframe(ordered, buf, fr);
	}
	const out = legacyApply(ordered, buf);
	const after = scanFraming(out);
	if (after !== null && (after.chunked || after.unsupported)) {
		// rules must not change framing: refuse when the rewrite introduces
		// chunked or otherwise unsupported Transfer-Encoding (h1 and h2 alike)
		return { bytes: buf, fidelity: "raw", refused: RULE_FRAMING_REFUSAL };
	}
	return { bytes: out, fidelity: "raw", refused: null };
}
