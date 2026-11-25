// Immutable baseline loading shared by Chat's structured flow mutations.
//
// A missing head terminator is repaired only for the replay copy; the stored
// flow row stays untouched. Truncated or unavailable request bodies are
// refused rather than silently replaying partial bytes.

import { findHeadEnd, parseRequest } from "../../http/parser.js";
import { getFlow, getFlowBody } from "../../store/repo.js";

/** @typedef {import("better-sqlite3").Database} Database */
/** @typedef {{ db: Database, blobStore: import("../../store/blobs.js").BlobStore | null }} ToolCtx */
/** @typedef {{ code: string, message: string }} WriteRefusal */

const MAX_RAW_BYTES = 4 * 1024 * 1024;

/**
 * Builds a shaped refusal so call sites stay short.
 * @param {string} code
 * @param {string} message
 * @returns {WriteRefusal}
 */
function refusal(code, message) {
	return { code, message };
}

/**
 * Reconstructs one complete stored request.
 * @param {ToolCtx} ctx
 * @param {number} flowId
 * @returns {{ flow: import("../../store/repo.js").FlowRow, raw: Buffer } | WriteRefusal}
 */
export function baselineRequest(ctx, flowId) {
	const flow = getFlow(ctx.db, flowId);
	if (flow === undefined) {
		return refusal("baseline-not-found", `no flow ${flowId}`);
	}
	if (flow.state !== "complete") {
		return refusal(
			"baseline-not-replayable",
			`flow ${flowId} is ${flow.state}`,
		);
	}
	if (flow.req_body_truncated === 1) {
		return refusal("baseline-truncated", `flow ${flowId} truncated body`);
	}
	const body = getFlowBody(ctx.db, ctx.blobStore, flowId, "req");
	if (body === null && flow.req_body_ref !== null) {
		return refusal(
			"baseline-body-unavailable",
			`flow ${flowId} body unavailable`,
		);
	}
	if (body !== null && body.length !== flow.req_body_len) {
		return refusal(
			"baseline-body-mismatch",
			`flow ${flowId} body length mismatch`,
		);
	}
	let head = flow.req_head;
	if (findHeadEnd(head) === -1) {
		const eol = head.includes("\r\n") ? "\r\n\r\n" : "\n\n";
		head = Buffer.concat([head, Buffer.from(eol, "latin1")]);
	}
	const raw = Buffer.concat([head, body ?? Buffer.alloc(0)]);
	if (raw.length > MAX_RAW_BYTES) {
		return refusal("baseline-too-large", "baseline exceeds 4 MiB");
	}
	const parsed = parseRequest(raw, { defaultBody: "until-close" });
	if (parsed.warnings.includes("malformed-request-line")) {
		return refusal("baseline-invalid", `flow ${flowId} malformed request line`);
	}
	return { flow, raw };
}
