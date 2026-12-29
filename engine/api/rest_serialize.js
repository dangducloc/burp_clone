// Serializers and reply helpers for the engine API (split out of rest.js so
// no file crosses the 400-line rule). Rows in, JSON out; error → HTTP map.
import { z } from "zod";
import { isValidHookUrl } from "../pipeline/hooks.js";
import {
	FrozenError,
	InvalidRequestError,
	NetworkBudgetError,
	OutOfScopeError,
	TargetAmbiguousError,
} from "../pipeline/sender.js";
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
 * One WebSocket message for JSON. The payload travels base64 (bytes are the
 * truth, ADR-2); `text` is a convenience view and is null for binary frames.
 * @param {import("../store/repo.js").WsMessageRow} row
 * @returns {Record<string, unknown>}
 */
export function serializeWsMessage(row) {
	const payload = row.payload ?? Buffer.alloc(0);
	const original =
		row.original_payload === null || row.original_payload === undefined
			? null
			: row.original_payload;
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
		disposition: row.disposition ?? "forwarded",
		via: row.via ?? null,
		ts_ms: row.ts_ms,
		payload_b64: payload.toString("base64"),
		text: row.opcode === 2 ? null : utf8OrNull(payload),
		...(original === null
			? { original_payload_b64: null, original_text: null }
			: {
					original_payload_b64: original.toString("base64"),
					original_text: row.opcode === 2 ? null : utf8OrNull(original),
				}),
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
	if (err instanceof NetworkBudgetError) {
		return reply.code(429).send({
			error: "network-budget-exceeded",
			message: err.message,
		});
	}
	if (err instanceof InvalidRequestError) {
		return reply
			.code(400)
			.send({ error: "invalid-request", message: err.message });
	}
	if (err instanceof TargetAmbiguousError) {
		// Stage 0.2: an ambiguous target is a request problem, not a gateway one
		return reply
			.code(422)
			.send({ error: "target-ambiguous", message: err.message });
	}
	if (err instanceof FrozenError) {
		// Stage 1.4: 423 Locked — the operator kill switch refuses the send
		return reply
			.code(423)
			.send({ error: "frozen", level: err.level, message: err.message });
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
 * @property {string} [tempDir] - directory for temporary project export/import
 *   files; when absent the blob directory is used (older embedders)
 * @property {string} [extensionsDir] - engine-managed extension bundle
 *   directory (Phase 4.1); defaults to "data/extensions"
 * @property {string} [caDir] - machine-local CA directory (docs/ca.md);
 *   defaults to "data/ca"
 * @property {number} [bodyLimit]
 * @property {import("./auth.js").ApiAuthOptions} auth - per-run local API credentials
 * @property {{ open: (url?: string) => Promise<{ pid: number, profileDir: string, debugPort?: number | null }>, tabs?: () => Array<{ targetId: string, url: string, title: string }>, discovery?: (input: { targetUrl: string, maxPages: number, maxRequests: number, timeoutMs: number, caseId?: number, actor: "user" | "agent" }) => Promise<unknown> }} [browser]
 *   provided by embedders (bc serve) so the UI's Open Browser button works;
 *   without it the endpoint answers 501; `tabs` exposes the live M7 CDP
 *   session (empty when no browser with CDP is running)
 * @property {(input: { targetUrl: string, maxPages: number, maxRequests: number, timeoutMs: number, caseId?: number, actor: "user" | "agent" }) => Promise<unknown>} [discovery]
 *   provided by `bc serve` to launch a dedicated, bounded SPA discovery browser
 * @property {import("../pipeline/intercept.js").InterceptQueue} [intercept]
 *   shared with the proxy; present = intercept endpoints exist (bc serve)
 * @property {import("../pipeline/hooks.js").HookRegistry} [hooks]
 *   shared with the proxy; when absent one is created locally so the CRUD
 *   endpoints still work standalone
 * @property {import("../tools/intruder/manager.js").IntruderManager} [intruder]
 *   an existing manager; when absent one is created from `db`/`blobStore`
 * @property {import("../tools/macro/manager.js").MacroManager} [macros]
 *   an existing manager; when absent one is created from `db`/`blobStore`
 * @property {string} [payloadDir] - directory payload files are read from
 * @property {import("../tools/oast/manager.js").OastManager} [oast]
 *   the OAST manager whose tokens/interactions these endpoints expose; when
 *   absent one is created with the default port (the listener itself is
 *   started by `bc serve`, not by the API)
 * @property {import("../tools/ws_repeater/manager.js").WsRepeaterManager} [wsRepeater]
 *   the WS Repeater manager (Stage 5.3); when absent one is created from
 *   `db`/`blobStore` — `bc serve` injects the shared one so session frames
 *   land in the proxy's batch writer
 * @property {number} [oastPort] - display port for generated payload URLs
 *   when no manager is injected
 * @property {string} [uiDir] - serve the built UI (`ui/dist`) from this
 *   directory; the packaged bundle sets it, development leaves it unset
 *   because Vite serves the UI there
 */
