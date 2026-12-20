// Shared result helpers for the MCP tools.
//
// MCP distinguishes protocol failures from tool failures: a tool-level
// failure answers with a normal result and `isError: true`, so the client
// can show the message without losing the session.
//
// Stage 1.2 (secret boundary): every string field MCP returns passes the
// redaction pipeline — the inventory in docs/egress.md classifies each
// surface. Raw wire bytes stay trusted-local (UI/REST); MCP egress is
// redacted evidence.

import { redactText } from "../tools/redact.js";

/**
 * A successful tool result carrying a JSON payload.
 * @param {unknown} value
 * @returns {{ content: Array<{ type: "text", text: string }> }}
 */
export function jsonResult(value) {
	return {
		content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
	};
}

/**
 * A tool-level failure: the message is plain text, not JSON.
 * @param {string} message
 * @returns {{ content: Array<{ type: "text", text: string }>, isError: true }}
 */
export function errorResult(message) {
	return { content: [{ type: "text", text: message }], isError: true };
}

export const MCP_LIST_MAX_OUTPUT_BYTES = 64 * 1024;

const FLOW_SUMMARY_FIELDS = [
	"id",
	"ts_ms",
	"duration_ms",
	"source",
	"state",
	"error",
	"cause",
	"fidelity",
	"in_scope",
	"scheme",
	"host",
	"port",
	"method",
	"target",
	"http_version",
	"status",
	"req_content_type",
	"res_content_type",
	"req_body_len",
	"req_body_seen",
	"req_body_truncated",
	"res_body_len",
	"res_body_seen",
	"res_body_truncated",
	"tls_info",
	"tags",
	"notes",
	"parent_flow_id",
	"exchange_id",
];

/**
 * Explicit metadata projection shared by list_flows and search_flows. Storage
 * buffers, body refs, and other wire fields can never leak through SELECT *.
 * @param {import("../store/repo.js").FlowRow} flow
 */
export function flowSummary(flow) {
	/** @type {Record<string, unknown>} */
	const out = {};
	const source = /** @type {Record<string, unknown>} */ (flow);
	for (const field of FLOW_SUMMARY_FIELDS) out[field] = source[field];
	// target carries the query string — token-shaped query params are secret
	// shapes (Stage 1.2 inventory: list_flows/search_flows/get_sitemap target)
	if (typeof out.target === "string") out.target = redactText(out.target).text;
	return out;
}

/**
 * Keeps ordinary list responses unchanged. Oversized lists become an explicit
 * envelope containing the largest whole-item prefix that fits the byte cap.
 * @param {unknown[]} items
 * @param {number} [maxBytes]
 * @returns {{ content: Array<{ type: "text", text: string }> }}
 */
export function jsonListResult(items, maxBytes = MCP_LIST_MAX_OUTPUT_BYTES) {
	const text = JSON.stringify(items, null, 2);
	const totalBytes = Buffer.byteLength(text);
	if (totalBytes <= maxBytes) {
		return { content: [{ type: "text", text }] };
	}
	/** @type {unknown[]} */
	const prefix = [];
	for (const item of items) {
		const candidate = {
			truncated: true,
			total_items: items.length,
			total_bytes: totalBytes,
			returned_items: prefix.length + 1,
			items: [...prefix, item],
		};
		if (Buffer.byteLength(JSON.stringify(candidate, null, 2)) > maxBytes) {
			break;
		}
		prefix.push(item);
	}
	return jsonResult({
		truncated: true,
		total_items: items.length,
		total_bytes: totalBytes,
		returned_items: prefix.length,
		items: prefix,
	});
}
