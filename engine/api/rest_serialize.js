// Serializers and reply helpers for the engine API (split out of rest.js so
// no file crosses the 400-line rule). Rows in, JSON out; error → HTTP map.
import { z } from "zod";
import { decodeContent, unchunk } from "../http/decode.js";
import { findHeader } from "../http/model.js";
import { findHeadEnd, parseRequest, parseResponse } from "../http/parser.js";
import { isValidHookUrl } from "../pipeline/hooks.js";
import { InvalidRequestError, OutOfScopeError } from "../pipeline/sender.js";
import { getFlow, getFlowBody } from "../store/repo.js";
import { MacroError } from "../tools/macro/manager.js";
import { WS_OPCODE_NAMES } from "./rest_schemas.js";

/**
 * A payload is shown as text only when it round-trips through UTF-8 — a
 * binary frame must not be silently mangled into replacement characters.
 * @param {Buffer} buf
 * @returns {string | null}
 */
export function utf8OrNull(buf) {
	if (buf.length === 0) return "";
	const text = buf.toString("utf8");
	return Buffer.from(text, "utf8").equals(buf) ? text : null;
}

/**
 * One OAST callback for JSON: headers come back parsed, the body travels as
 * base64 plus a text view when it is valid UTF-8 (the payload is whatever the
 * target sent, so it is never assumed to be text).
 * @param {import("../store/repo.js").OastInteractionRow} row
 * @returns {Record<string, unknown>}
 */
export function serializeOastInteraction(row) {
	const body = row.body ?? Buffer.alloc(0);
	return {
		id: row.id,
		token: row.token,
		token_id: row.token_id,
		known: row.token_id !== null,
		ts_ms: row.ts_ms,
		remote_addr: row.remote_addr,
		method: row.method,
		path: row.path,
		host_header: row.host_header,
		headers: JSON.parse(row.headers),
		body_b64: body.toString("base64"),
		body_text: utf8OrNull(body),
		body_len: row.body_len,
		truncated: row.truncated === 1,
	};
}

/**
 * A scan for JSON: the JSON columns come back parsed, so a client does not
 * have to know they were stored as strings.
 * @param {import("../store/repo.js").ScanJobRow} row
 * @returns {Record<string, unknown>}
 */
export function serializeScan(row) {
	const { request_b64, checks, points, config, ...rest } = row;
	void request_b64; // the probed request stays in the database, not in every list response
	return {
		...rest,
		checks: JSON.parse(checks),
		points: JSON.parse(points),
		config: JSON.parse(config),
	};
}

/**
 * A plan for JSON. Byte offsets stay out: a caller needs to know *what* will
 * be probed and how many requests that is, not where in the buffer it sits.
 * @param {import("../tools/scanner/plan.js").ScanPlan} plan
 * @returns {Record<string, unknown>}
 */
export function serializePlan(plan) {
	return {
		total: plan.total,
		baseline: plan.baseline,
		hash: plan.hash,
		checks: plan.checks,
		target: plan.target,
		points: plan.points.map((point) => ({
			id: point.id,
			location: point.location,
			name: point.name,
			original: point.original,
		})),
		step_count: plan.steps.length,
		// the preview is capped: a plan can carry thousands of steps
		steps: plan.steps.slice(0, 100).map((step) => ({
			seq: step.seq,
			point_id: step.pointId,
			check_id: step.checkId,
			payload: step.payload,
		})),
	};
}

/**
 * One WebSocket message for JSON. The payload travels base64 (bytes are the
 * truth, ADR-2); `text` is a convenience view and is null for binary frames.
 * @param {import("../store/repo.js").WsMessageRow} row
 * @returns {Record<string, unknown>}
 */
export function serializeWsMessage(row) {
	const payload = row.payload ?? Buffer.alloc(0);
	return {
		id: row.id,
		direction: row.direction,
		opcode: row.opcode,
		opcode_name:
			WS_OPCODE_NAMES[
				/** @type {keyof typeof WS_OPCODE_NAMES} */ (row.opcode)
			] ?? String(row.opcode),
		size: row.size,
		note: row.note,
		ts_ms: row.ts_ms,
		payload_b64: payload.toString("base64"),
		text: row.opcode === 2 ? null : utf8OrNull(payload),
	};
}

export const HOOK_INPUT = z
	.object({
		name: z.string().min(1).max(128),
		event: z.enum(["on_request", "on_response"]),
		url: z
			.string()
			.max(2048)
			.refine(isValidHookUrl, { message: "url must be http(s)" }),
		include_body: z.boolean().optional(),
		redact_secrets: z.boolean().optional(),
		max_bytes: z
			.number()
			.int()
			.min(64)
			.max(1024 * 1024)
			.optional(),
		timeout_ms: z.number().int().min(100).max(30000).optional(),
		enabled: z.boolean().optional(),
	})
	.strict();

export const HOOK_PATCH = HOOK_INPUT.partial();

/**
 * Strips wire bytes from a row for JSON; heads come back base64-encoded only
 * when asked for (they can still be tens of KB each).
 * @param {import("../store/repo.js").FlowRow} row
 * @param {{ includeHeads?: boolean }} [opts]
 */
export function serializeFlow(row, opts = {}) {
	const { req_head, req_body, res_head, res_body, ...meta } = row;
	/** @type {Record<string, unknown>} */
	const out = { ...meta };
	if (opts.includeHeads) {
		out.req_head_b64 = req_head.toString("base64");
		out.res_head_b64 = res_head === null ? null : res_head.toString("base64");
	}
	return out;
}

/**
 * Rebuilds one side of a flow as the raw message bytes (head + body), the
 * way the wire carried it.
 * @param {import("better-sqlite3").Database} db
 * @param {import("../store/blobs.js").BlobStore | null} blobStore
 * @param {number} flowId
 * @param {"req" | "res"} side
 * @returns {Buffer | null} null when the flow does not exist
 */
export function flowMessage(db, blobStore, flowId, side) {
	const flow = getFlow(db, flowId);
	if (flow === undefined) return null;
	if (side === "req") {
		const body = getFlowBody(db, blobStore, flowId, "req") ?? Buffer.alloc(0);
		return Buffer.concat([flow.req_head, body]);
	}
	const head = flow.res_head ?? Buffer.alloc(0);
	const body = getFlowBody(db, blobStore, flowId, "res") ?? Buffer.alloc(0);
	return Buffer.concat([head, body]);
}

/**
 * Maps a macro or send failure to an HTTP reply.
 * @param {import("fastify").FastifyReply} reply
 * @param {unknown} err
 * @returns {import("fastify").FastifyReply}
 */
export function sendFailure(reply, err) {
	if (err instanceof MacroError) {
		const code =
			err.code === "not-found" ? 404 : err.code === "out-of-scope" ? 403 : 422;
		return reply.code(code).send({ error: err.code, message: err.message });
	}
	if (err instanceof OutOfScopeError) {
		return reply.code(403).send({
			error: "out-of-scope",
			host: err.target.host,
			port: err.target.port,
			path: err.target.path,
		});
	}
	if (err instanceof InvalidRequestError) {
		return reply
			.code(400)
			.send({ error: "invalid-request", message: err.message });
	}
	return reply.code(502).send({
		error: "send-failed",
		message: err instanceof Error ? err.message : String(err),
	});
}

/**
 * @typedef {Object} ApiAppOptions
 * @property {import("better-sqlite3").Database} db
 * @property {import("../store/blobs.js").BlobStore | null | undefined} [blobStore]
 * @property {number} [bodyLimit]
 * @property {{ open: (url?: string) => Promise<{ pid: number, profileDir: string, debugPort?: number | null }>, tabs?: () => Array<{ targetId: string, url: string, title: string }> }} [browser]
 *   provided by embedders (bc serve) so the UI's Open Browser button works;
 *   without it the endpoint answers 501; `tabs` exposes the live M7 CDP
 *   session (empty when no browser with CDP is running)
 * @property {import("../pipeline/intercept.js").InterceptQueue} [intercept]
 *   shared with the proxy; present = intercept endpoints exist (bc serve)
 * @property {import("../pipeline/hooks.js").HookRegistry} [hooks]
 *   shared with the proxy; when absent one is created locally so the CRUD
 *   endpoints still work standalone
 * @property {import("../tools/intruder/manager.js").IntruderManager} [intruder]
 *   an existing manager; when absent one is created from `db`/`blobStore`
 * @property {import("../tools/macro/manager.js").MacroManager} [macros]
 *   an existing manager; when absent one is created from `db`/`blobStore`
 * @property {import("../chat/manager.js").ChatManager} [chat]
 *   the M8 chatbot manager; when absent one is created from `db`/`blobStore`
 *   with an env-configured provider (lazily — tests inject fakes)
 * @property {import("../agent/manager.js").AgentTaskManager} [agentTasks]
 *   the multi-step agent task manager; when absent one is created sharing
 *   the chat manager's provider (tests inject their own)
 * @property {string} [payloadDir] - directory payload files are read from
 * @property {import("../tools/scanner/manager.js").ScannerManager} [scanner]
 *   an existing active-scanner manager; when absent one is created from
 *   `db`/`blobStore`
 * @property {import("../tools/oast/manager.js").OastManager} [oast]
 *   the OAST manager whose tokens/interactions these endpoints expose; when
 *   absent one is created with the default port (the listener itself is
 *   started by `bc serve`, not by the API)
 * @property {number} [oastPort] - display port for generated payload URLs
 *   when no manager is injected
 * @property {string} [uiDir] - serve the built UI (`ui/dist`) from this
 *   directory; the packaged bundle sets it, development leaves it unset
 *   because Vite serves the UI there
 */

/**
 * The readable view of a stored body: chunked framing removed and
 * content-encoding undone. The stored bytes stay the source of truth — this
 * is only a view of them.
 *
 * The Content-Type is taken from the stored head when the flow row has none
 * (flows recorded before the res_content_type column existed) — the head is
 * kept for every flow, so old ones preview just like new ones.
 * @param {import("../store/repo.js").FlowRow} flow
 * @param {"req" | "res"} side
 * @param {Buffer | null} raw - the stored body bytes
 * @returns {{ body: Buffer, contentType: string | null }}
 */
export function decodedBody(flow, side, raw) {
	let body = raw ?? Buffer.alloc(0);
	let contentType =
		side === "req" ? flow.req_content_type : flow.res_content_type;
	const headBuf = side === "req" ? flow.req_head : flow.res_head;
	if (headBuf === null || headBuf === undefined) {
		return { body, contentType };
	}
	const headEnd = findHeadEnd(headBuf);
	if (headEnd === -1) return { body, contentType };
	const head =
		side === "req"
			? parseRequest(headBuf.subarray(0, headEnd))
			: parseResponse(headBuf.subarray(0, headEnd));
	const headType = findHeader(head.headers, "content-type");
	if (headType !== null) contentType = headType;
	const te = findHeader(head.headers, "transfer-encoding");
	if (te !== null && /chunked/i.test(te)) {
		body = unchunk(body).body;
	}
	const enc = findHeader(head.headers, "content-encoding");
	if (enc !== null) {
		const out = decodeContent(body, enc);
		if (out.body !== null) body = out.body;
	}
	return { body, contentType };
}
