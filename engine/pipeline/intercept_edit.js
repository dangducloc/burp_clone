// Intercept edit normalization (Phase 3 Stage 0.3): the operator edits held
// bytes in a text surface, so the result may arrive with bare-LF head lines
// and a stale Content-Length. Before the edit goes on the wire, the head
// framing is restored and Content-Length is recalculated — the bytes the
// other side receives are exactly the normalized edited bytes, never a
// silently corrupted message.
import { RE2 } from "re2";
import { findHeadEnd } from "../http/parser.js";

/**
 * Normalizes an edited intercept message. Unedited passthrough and
 * unparseable edits are returned untouched.
 * @param {Buffer} edited - the operator's bytes
 * @param {Buffer} original - the bytes as they were held
 * @returns {Buffer}
 */
export function normalizeEditedMessage(edited, original) {
	if (edited.equals(original)) return edited;
	const headEnd = findHeadEnd(edited);
	if (headEnd === -1) return edited;
	let out = edited;
	// a text-editor edit can strip the CR of a CRLF terminator; restore it
	// when the held message used CRLF framing
	const originalHead = original.toString("latin1", 0, findHeadEnd(original));
	if (originalHead.includes("\r\n")) {
		const head = out.toString("latin1", 0, headEnd);
		const repaired = head.replace(new RE2(/\r?\n/g), "\r\n");
		if (repaired !== head) {
			out = Buffer.concat([
				Buffer.from(repaired, "latin1"),
				out.subarray(headEnd),
			]);
		}
	}
	// a body edit changes the length: reframe Content-Length so the receiver
	// reads the whole body and stops exactly at its end
	const headEnd2 = findHeadEnd(out);
	const head = out.toString("latin1", 0, headEnd2);
	if (new RE2(/transfer-encoding:[^\r\n]*chunked/i).test(head)) {
		return out; // chunked framing declares its own boundaries
	}
	if (!new RE2(/content-length:\s*\d+/i).test(head)) {
		return out;
	}
	const bodyLen = out.length - headEnd2;
	const fixed = head.replace(
		new RE2(/(content-length:)\s*\d+/gi),
		`$1 ${bodyLen}`,
	);
	if (fixed === head) return out;
	return Buffer.concat([Buffer.from(fixed, "latin1"), out.subarray(headEnd2)]);
}
