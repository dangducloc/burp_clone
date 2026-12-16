// Structured endpoint context for the MCP probing tools. Captured values stay
// out of the response; mutation reads them from the original flow separately.
import {
	decodedBody,
	FLOW_VIEW_MAX_OUTPUT_LENGTH,
} from "../../http/flow_view.js";
import { decodeText } from "../../store/blobs.js";
import { getFlow, getFlowBody } from "../../store/repo.js";
import { documentBaseUrl, extractForms } from "./context.js";
import { extractInsertionPoints } from "./points.js";

/** @typedef {import("better-sqlite3").Database} Database */
/** @typedef {{ db: Database, blobStore: import("../../store/blobs.js").BlobStore | null }} ToolCtx */

const MAX_POINTS = 50;

/**
 * Point summaries without captured values.
 * @param {Buffer} raw
 */
function insertionPointSummaries(raw) {
	return extractInsertionPoints(raw)
		.slice(0, MAX_POINTS)
		.map((point) => ({
			id: point.id,
			location: point.location,
			name: point.name,
			value_present: point.original !== "",
			value_length: point.original.length,
		}));
}

/**
 * Whether ambient credentials exist; values stay redacted.
 * @param {Buffer} head
 */
function requestAuth(head) {
	const text = head.toString("latin1").toLowerCase();
	return {
		cookie: /(^|\r?\n)cookie:/.test(text),
		authorization: /(^|\r?\n)authorization:/.test(text),
	};
}

/**
 * Structured context for one recorded exchange: request insertion points plus
 * forms found in its HTML response. This is the compact counterpart to
 * `get_response`; it is safe to call before deciding what to probe.
 * @param {ToolCtx} ctx
 * @param {{ flow_id: number }} args
 * @returns {string} JSON
 */
export function runGetEndpointContext(ctx, args) {
	const id = Number(args.flow_id);
	const flow = getFlow(ctx.db, id);
	if (flow === undefined || Number.isNaN(id)) {
		return JSON.stringify({ error: `no flow with id ${args.flow_id}` });
	}
	const reqBody = getFlowBody(ctx.db, ctx.blobStore, id, "req");
	const resBody = getFlowBody(ctx.db, ctx.blobStore, id, "res");
	const raw = Buffer.concat([flow.req_head, reqBody ?? Buffer.alloc(0)]);
	const decoded = decodedBody(flow, "res", resBody, {
		maxOutputLength: FLOW_VIEW_MAX_OUTPUT_LENGTH,
	});
	const contentType = (decoded.contentType ?? "").toLowerCase();
	const html =
		decoded.error === null &&
		(contentType.includes("html") ||
			decoded.body.subarray(0, 1).toString("latin1") === "<")
			? (decodeText(decoded.body) ?? "")
			: "";
	const baseUrl = documentBaseUrl(flow);
	return JSON.stringify({
		id,
		request: {
			method: flow.method,
			url: `${flow.scheme}://${flow.host}:${flow.port}${flow.target}`,
			content_type: flow.req_content_type,
			auth: requestAuth(flow.req_head),
			points: insertionPointSummaries(raw),
		},
		response: {
			status: flow.status,
			content_type: flow.res_content_type,
			body_len: resBody?.length ?? 0,
		},
		forms: extractForms(html, baseUrl),
		probe: {
			point_hint:
				"mutate_flow {flow_id, mutation:{op:'set_point',point_id,value}} → request_b64 → send_request | save_poc_to_repeater",
			form_hint:
				"mutate_flow {flow_id, mutation:{op:'set_form',action|form_index,values}} → request_b64 → send_request | save_poc_to_repeater",
		},
	});
}
