// Readable views of stored flow bodies. Raw bytes remain the source of truth;
// every consumer below receives a bounded, non-mutating decode of those bytes.
import { decodeContent, unchunk } from "./decode.js";
import { findHeader } from "./model.js";
import { findHeadEnd, parseRequest, parseResponse } from "./parser.js";

/** Shared decompression cap for text-oriented flow consumers. */
export const FLOW_VIEW_MAX_OUTPUT_LENGTH = 4 * 1024 * 1024;

/**
 * The readable view of a stored body: chunked framing removed and
 * content-encoding undone. The stored bytes stay the source of truth — this
 * is only a view of them.
 *
 * The Content-Type is taken from the stored head when the flow row has none
 * (flows recorded before the res_content_type column existed) — the head is
 * kept for every flow, so old ones preview just like new ones.
 *
 * Decode failures retain the REST view's historical fallback bytes while
 * reporting `error`, allowing text consumers to skip bad content explicitly.
 * @param {import("../store/repo.js").FlowRow} flow
 * @param {"req" | "res"} side
 * @param {Buffer | null} raw - the stored body bytes
 * @param {{ maxOutputLength?: number }} [opts]
 * @returns {{ body: Buffer, contentType: string | null, error: string | null, truncated: boolean }}
 */
export function decodedBody(flow, side, raw, opts = {}) {
	let body = raw ?? Buffer.alloc(0);
	let contentType =
		side === "req" ? flow.req_content_type : flow.res_content_type;
	let error = null;
	let truncated = false;
	const headBuf = side === "req" ? flow.req_head : flow.res_head;
	if (headBuf === null || headBuf === undefined) {
		return { body, contentType, error, truncated };
	}
	const headEnd = findHeadEnd(headBuf);
	if (headEnd === -1) return { body, contentType, error, truncated };
	const head =
		side === "req"
			? parseRequest(headBuf.subarray(0, headEnd))
			: parseResponse(headBuf.subarray(0, headEnd));
	const headType = findHeader(head.headers, "content-type");
	if (headType !== null) contentType = headType;
	const te = findHeader(head.headers, "transfer-encoding");
	if (te !== null && /chunked/i.test(te)) {
		const out = unchunk(body);
		body = out.body;
		if (out.malformed) error = "malformed-chunked-body";
		else if (!out.complete) error = "incomplete-chunked-body";
	}
	const enc = findHeader(head.headers, "content-encoding");
	if (enc !== null) {
		const out = decodeContent(body, enc, opts);
		if (out.body !== null) body = out.body;
		if (out.error !== null) error = out.error;
		truncated = out.truncated;
	}
	return { body, contentType, error, truncated };
}
