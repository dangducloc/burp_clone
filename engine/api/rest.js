import { createReadStream, writeFileSync } from "node:fs";
import fastifyWebsocket from "@fastify/websocket";
import Fastify from "fastify";
import { z } from "zod";
import { makeProviderFromEnv } from "../../agent/providers/index.js";
import { AgentTaskError, AgentTaskManager } from "../agent/index.js";
import { ChatError, ChatManager } from "../chat/index.js";
import { decodeContent, unchunk } from "../http/decode.js";
import { findHeader } from "../http/model.js";
import { findHeadEnd, parseRequest, parseResponse } from "../http/parser.js";
import { importHar } from "../import/har.js";
import { HookRegistry, isValidHookUrl } from "../pipeline/hooks.js";
import { isValidRuleRegex } from "../pipeline/rules.js";
import { isValidRegex, matchScope } from "../pipeline/scope.js";
import {
	InvalidRequestError,
	OutOfScopeError,
	sendRaw,
} from "../pipeline/sender.js";
import {
	exportProjectSnapshot,
	mergeProjectSnapshot,
	removeTempFile,
	snapshotFilename,
	tempSnapshotPath,
} from "../project/snapshot.js";
import { buildPreview, flowBaseUrl, PREVIEW_CSP } from "../render/index.js";
import { decodeText } from "../store/blobs.js";
import { bus, emitBrowserMessage, emitFlowEvent } from "../store/bus.js";
import {
	addAuditEntry,
	addDomSinkEvent,
	addRule,
	addScopeRule,
	clearFlows,
	countFlows,
	countFlowTrailers,
	countScanFindings,
	countWsMessages,
	deleteFlows,
	deleteRule,
	deleteScopeRule,
	findFlowForUrl,
	getFlow,
	getFlowBody,
	listAgentSteps,
	listAuditEntries,
	listBrowserEvents,
	listConnEvents,
	listDomSinkEvents,
	listFlows,
	listFlowTrailers,
	listPassiveFindings,
	listRules,
	listScopeRules,
	listSitemapRows,
	listWsMessages,
	savePassiveFindings,
	searchFlows,
	setChatSessionMode,
	setRuleEnabled,
	setScopeRuleEnabled,
	updateFlowAnnotations,
} from "../store/repo.js";
import { compareMessages } from "../tools/comparer.js";
import {
	DECODER_DIRECTIONS,
	DECODER_OPS,
	transform,
} from "../tools/decoder.js";
import { exportRequest } from "../tools/export/index.js";
import { isValidMatchPattern } from "../tools/intruder/diff.js";
import { IntruderError } from "../tools/intruder/index.js";
import { IntruderManager } from "../tools/intruder/manager.js";
import { isValidExtractionPattern } from "../tools/macro/extract.js";
import {
	MacroError,
	MacroManager,
	serializeMacro,
} from "../tools/macro/manager.js";
import { OastManager } from "../tools/oast/manager.js";
import { runPassiveChecks } from "../tools/passive/index.js";
import { CHECK_IDS } from "../tools/scanner/checks.js";
import { ScannerError, ScannerManager } from "../tools/scanner/manager.js";
import { HARD_MAX_REQUESTS } from "../tools/scanner/plan.js";
import { buildSitemap } from "../tools/sitemap.js";
import { registerStaticUi } from "./static.js";

/** Only the shape the import consumes is validated; entries are lenient. */
const HAR_SCHEMA = z.object({
	log: z.object({
		entries: z.array(z.unknown()),
	}),
});

const LIST_QUERY = z.object({
	limit: z.coerce.number().int().min(1).max(10000).default(100),
	offset: z.coerce.number().int().min(0).default(0),
	source: z
		.enum([
			"proxy",
			"repeater",
			"intruder",
			"macro",
			"agent",
			"browser",
			"import",
			"scanner",
		])
		.optional(),
	host: z.string().min(1).max(253).optional(),
	target: z.string().min(1).max(2048).optional(),
	in_scope: z
		.enum(["0", "1"])
		.transform((v) => v === "1")
		.optional(),
	q: z.string().min(1).max(256).optional(),
});

const ANNOTATIONS = z
	.object({
		tags: z.array(z.string().max(64)).max(32).optional(),
		notes: z.string().max(65536).optional(),
		in_scope: z.boolean().optional(),
	})
	.strict();

const SCOPE_INPUT = z.object({
	kind: z.enum(["include", "exclude"]),
	host_regex: z.string().min(1).max(512).refine(isValidRegex, {
		message: "host_regex is not a valid regular expression",
	}),
	path_regex: z
		.string()
		.max(512)
		.refine(isValidRegex, {
			message: "path_regex is not a valid regular expression",
		})
		.optional(),
	note: z.string().max(512).optional(),
});

const SCOPE_PATCH = z.object({
	enabled: z.boolean(),
});

const DELETE_FLOWS = z.union([
	z
		.object({ ids: z.array(z.number().int().positive()).min(1).max(10000) })
		.strict(),
	z.object({ all: z.literal(true) }).strict(),
]);

const BROWSER_OPEN = z.object({
	url: z.url().max(2048).optional(),
});

const RULE_INPUT = z.object({
	target: z.enum(["request", "response", "header", "body"]),
	regex: z.string().min(1).max(512).refine(isValidRuleRegex, {
		message: "regex is not a valid RE2 pattern",
	}),
	replacement: z.string().max(2048).optional(),
});

const RULE_PATCH = z.object({ enabled: z.boolean() }).strict();

const INTERCEPT_TOGGLE = z.object({ enabled: z.boolean() }).strict();

const INTERCEPT_FORWARD = z.object({
	raw_b64: z
		.string()
		.max(4 * 1024 * 1024)
		.optional(),
});

const REPEATER_SEND = z.object({
	raw_b64: z
		.string()
		.min(1)
		.max(4 * 1024 * 1024),
	follow_redirects: z.boolean().optional(),
	macro_ids: z.array(z.number().int().positive()).max(16).optional(),
	scheme: z.enum(["http", "https"]).optional(),
	port: z.number().int().min(1).max(65535).optional(),
});

/** One extraction rule of a macro (M10). */
const MACRO_EXTRACTION = z.object({
	name: z
		.string()
		.min(1)
		.max(64)
		.regex(/^[A-Za-z0-9_.-]+$/, "token names use letters, digits, _ - ."),
	pattern: z.string().min(1).max(512).refine(isValidExtractionPattern, {
		message: "pattern is not a valid RE2 pattern",
	}),
});

const MACRO_INPUT = z.object({
	name: z.string().min(1).max(128),
	raw_b64: z
		.string()
		.min(1)
		.max(4 * 1024 * 1024),
	extractions: z.array(MACRO_EXTRACTION).max(16).optional(),
	notes: z.string().max(4096).optional(),
});

const MACRO_PATCH = z
	.object({
		name: z.string().min(1).max(128).optional(),
		raw_b64: z
			.string()
			.min(1)
			.max(4 * 1024 * 1024)
			.optional(),
		extractions: z.array(MACRO_EXTRACTION).max(16).optional(),
		notes: z.string().max(4096).optional(),
	})
	.strict();

const MACRO_RESOLVE = z.object({
	raw_b64: z
		.string()
		.min(1)
		.max(4 * 1024 * 1024),
	macro_ids: z.array(z.number().int().positive()).max(16).default([]),
});

const COMPARE_SIDE = z.object({
	flow_id: z.number().int().positive(),
	side: z.enum(["req", "res"]).default("res"),
});

const COMPARE_INPUT = z.object({ a: COMPARE_SIDE, b: COMPARE_SIDE }).strict();

const DECODE_INPUT = z.object({
	op: z.enum(DECODER_OPS),
	direction: z.enum(DECODER_DIRECTIONS),
	input_b64: z
		.string()
		.min(1)
		.max(16 * 1024 * 1024),
});

const BODY_QUERY = z.object({
	side: z.enum(["req", "res"]).default("res"),
	decoded: z
		.enum(["0", "1"])
		.transform((v) => v === "1")
		.optional(),
	meta: z
		.enum(["0", "1"])
		.transform((v) => v === "1")
		.optional(),
});

const PAYLOAD_SOURCE = z.discriminatedUnion("type", [
	z.object({
		type: z.literal("manual"),
		values: z.array(z.string().max(4096)).max(100000),
	}),
	z.object({
		type: z.literal("range"),
		from: z.number().int(),
		to: z.number().int(),
		step: z.number().int().positive().optional(),
	}),
	z.object({
		type: z.literal("file"),
		path: z.string().min(1).max(512),
	}),
]);

const INTRUDER_PROCESSORS = z.object({
	prefix: z.string().max(512).optional(),
	suffix: z.string().max(512).optional(),
	encode: z.enum(["none", "url", "base64", "hex"]).optional(),
	hash: z.enum(["none", "md5", "sha1", "sha256"]).optional(),
});

const INTRUDER_CONFIG = z.object({
	concurrency: z.number().int().min(1).max(64).optional(),
	delay_ms: z.number().int().min(0).max(60000).optional(),
	rate_per_sec: z.number().min(0).max(1000).optional(),
	follow_redirects: z.boolean().optional(),
	timeout_ms: z.number().int().min(100).max(300000).optional(),
	baseline: z.boolean().optional(),
});

const INTRUDER_JOB = z.object({
	raw_b64: z
		.string()
		.min(1)
		.max(4 * 1024 * 1024),
	mode: z.enum(["sniper", "pitchfork", "clusterbomb"]),
	payload_sets: z.array(PAYLOAD_SOURCE).min(1).max(16),
	processors: INTRUDER_PROCESSORS.optional(),
	config: INTRUDER_CONFIG.optional(),
	match_pattern: z
		.string()
		.max(512)
		.refine(isValidMatchPattern, {
			message: "match_pattern is not a valid RE2 pattern",
		})
		.optional(),
	macro_ids: z.array(z.number().int().positive()).max(16).optional(),
});

/** Check ids the scanner knows; an unknown id is a caller mistake, not a skip. */
const SCANNER_CHECKS = z
	.array(z.string().min(1).max(64))
	.max(16)
	.refine((ids) => ids.every((id) => CHECK_IDS.includes(id)), {
		message: "unknown check id",
	});

const SCANNER_POINTS = z.array(z.string().min(1).max(128)).max(64);

const SCANNER_PLAN_INPUT = z.object({
	flow_id: z.number().int().positive(),
	checks: SCANNER_CHECKS.optional(),
	points: SCANNER_POINTS.optional(),
});

const SCANNER_START_INPUT = SCANNER_PLAN_INPUT.extend({
	max_requests: z.number().int().min(1).max(HARD_MAX_REQUESTS).optional(),
	// the plan's hash, echoed back after the user approved the plan
	confirm_hash: z.string().length(64).optional(),
	config: z
		.object({
			concurrency: z.number().int().min(1).max(16).optional(),
			delay_ms: z.number().int().min(0).max(60000).optional(),
			rate_per_sec: z.number().min(0).max(200).optional(),
			timeout_ms: z.number().int().min(100).max(300000).optional(),
		})
		.optional(),
});

/** One DOM sink report from the extension. Values are capped, not trusted. */
const DOM_SINK_EVENT = z.object({
	sink: z.string().min(1).max(64),
	target: z.string().max(256).optional(),
	url: z.string().max(2048).optional(),
	value: z.string().max(8192).optional(),
	value_len: z.number().int().min(0).optional(),
	ts: z.number().int().min(0).optional(),
});

const DOM_SINKS_INPUT = z.object({
	events: z.array(DOM_SINK_EVENT).min(1).max(100),
});

const DOM_SINKS_QUERY = z.object({
	limit: z.coerce.number().int().min(1).max(1000).default(200),
	offset: z.coerce.number().int().min(0).default(0),
	flow_id: z.coerce.number().int().positive().optional(),
});

const SEND_TO_REPEATER_INPUT = z.object({
	url: z.string().min(1).max(2048),
});

const OAST_PAYLOAD_INPUT = z
	.object({
		note: z.string().max(512).optional(),
		label: z.string().max(512).optional(),
		flow_id: z.number().int().positive().optional(),
	})
	.strict();

const OAST_LIST_QUERY = z.object({
	limit: z.coerce.number().int().min(1).max(500).default(100),
	offset: z.coerce.number().int().min(0).default(0),
});

const OAST_INTERACTIONS_QUERY = z.object({
	token: z.string().min(1).max(128).optional(),
	limit: z.coerce.number().int().min(1).max(1000).default(100),
	offset: z.coerce.number().int().min(0).default(0),
});

const SCANNER_FINDINGS_QUERY = z.object({
	limit: z.coerce.number().int().min(1).max(2000).default(500),
	offset: z.coerce.number().int().min(0).default(0),
	severity: z.enum(["low", "medium", "high"]).optional(),
});

const INTRUDER_RESULTS_QUERY = z.object({
	limit: z.coerce.number().int().min(1).max(10000).default(100),
	offset: z.coerce.number().int().min(0).default(0),
	sort: z
		.enum([
			"seq",
			"position",
			"payload",
			"status",
			"res_len",
			"diff",
			"matched",
			"ts_ms",
		])
		.default("seq"),
	order: z.enum(["asc", "desc"]).default("asc"),
	matched_only: z
		.enum(["0", "1"])
		.transform((v) => v === "1")
		.optional(),
});

/** Default POST body cap — a full Juice Shop session export fits below it. */
const DEFAULT_BODY_LIMIT = 64 * 1024 * 1024;

const PASSIVE_SCAN = z.object({
	ids: z.array(z.number().int().positive()).min(1).max(1000).optional(),
	limit: z.coerce.number().int().min(1).max(1000).default(200),
});

const EXPORT_INPUT = z.object({
	flow_id: z.number().int().positive(),
	format: z.enum(["curl", "python"]),
	scheme: z.enum(["http", "https"]).optional(),
});

const WS_MESSAGES_QUERY = z.object({
	limit: z.coerce.number().int().min(1).max(5000).default(1000),
	offset: z.coerce.number().int().min(0).default(0),
});

/** RFC 6455 opcode names, for display. */
const WS_OPCODE_NAMES = {
	0: "continuation",
	1: "text",
	2: "binary",
	8: "close",
	9: "ping",
	10: "pong",
};

/**
 * A payload is shown as text only when it round-trips through UTF-8 — a
 * binary frame must not be silently mangled into replacement characters.
 * @param {Buffer} buf
 * @returns {string | null}
 */
function utf8OrNull(buf) {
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
function serializeOastInteraction(row) {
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
function serializeScan(row) {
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
function serializePlan(plan) {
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
function serializeWsMessage(row) {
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

const HOOK_INPUT = z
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

const HOOK_PATCH = HOOK_INPUT.partial();

/**
 * Strips wire bytes from a row for JSON; heads come back base64-encoded only
 * when asked for (they can still be tens of KB each).
 * @param {import("../store/repo.js").FlowRow} row
 * @param {{ includeHeads?: boolean }} [opts]
 */
function serializeFlow(row, opts = {}) {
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
function flowMessage(db, blobStore, flowId, side) {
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
function sendFailure(reply, err) {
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
function decodedBody(flow, side, raw) {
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

/**
 * Engine REST API (Fastify), versioned under /v1, plus the WebSocket /events
 * stream fed by the in-process store bus (proxy + HAR import emit into it).
 *
 * M4 scope: flows CRUD-ish (list/get/body/delete/annotations), scope rules,
 * audit, conn events, search. Intercept/repeater/intruder endpoints arrive
 * with M5/M9; AI tool schemas derive from these zod definitions (ADR-4).
 * @param {ApiAppOptions} opts
 * @returns {import("fastify").FastifyInstance}
 */
export function createApiApp(opts) {
	const app = Fastify({ bodyLimit: opts.bodyLimit ?? DEFAULT_BODY_LIMIT });
	// binary uploads (the project snapshot import) arrive as raw bodies
	app.addContentTypeParser(
		["application/octet-stream", "application/x-sqlite3"],
		{ parseAs: "buffer" },
		(_req, body, done) => done(null, body),
	);
	// the built UI (packaged bundle) — registered before the routes so a
	// missing directory fails loudly at startup, not per request
	if (opts.uiDir !== undefined) {
		const served = registerStaticUi(app, { dir: opts.uiDir });
		if (!served) {
			throw new Error(`ui-dir does not exist: ${opts.uiDir}`);
		}
	}
	// the hook registry is DB-backed, so the API and the proxy always agree
	const hooks = opts.hooks ?? new HookRegistry({ db: opts.db });
	const oast =
		opts.oast ?? new OastManager({ db: opts.db, port: opts.oastPort ?? 8085 });
	const scanner =
		opts.scanner ??
		new ScannerManager({
			db: opts.db,
			blobStore: opts.blobStore ?? null,
			...(opts.hooks !== undefined ? { hooks: opts.hooks } : {}),
		});
	const intruder =
		opts.intruder ??
		new IntruderManager({
			db: opts.db,
			blobStore: opts.blobStore ?? null,
			payloadDir: opts.payloadDir ?? "data/payloads",
			hooks,
		});
	const macros =
		opts.macros ??
		new MacroManager({
			db: opts.db,
			blobStore: opts.blobStore ?? null,
			hooks,
		});
	// the chatbot provider comes from the environment and is built lazily, so
	// an API without keys still serves everything else (chat answers 503)
	const chat =
		opts.chat ??
		new ChatManager({
			db: opts.db,
			blobStore: opts.blobStore ?? null,
			makeProvider: () => makeProviderFromEnv(),
		});
	// the multi-step agent shares the chatbot's provider (and its hot-swap),
	// but runs read-only goals of its own (post-MVP backlog, ADR-20)
	const agentTasks =
		opts.agentTasks ??
		new AgentTaskManager({
			db: opts.db,
			blobStore: opts.blobStore ?? null,
			getProvider: () => chat.getProvider(),
		});
	// The websocket plugin's onRoute hook only sees routes registered after it
	// boots (avvio order) — so every route below lives inside this nested
	// plugin. Routes registered directly on `app` would silently miss the
	// websocket:true transformation.
	app.register(fastifyWebsocket, { options: { maxPayload: 1024 * 1024 } });
	app.register(async function routes(_fastify) {
		app.post("/v1/import", async (request, reply) => {
			const parsed = HAR_SCHEMA.safeParse(request.body);
			if (!parsed.success) {
				return reply.code(400).send({
					error: "invalid-har",
					message: "body must be a HAR JSON object with a log.entries array",
				});
			}
			const summary = importHar(opts.db, opts.blobStore ?? null, request.body);
			return reply.code(200).send(summary);
		});

		// project snapshot upload: merges the uploaded file's flows into the
		// live project (nothing is deleted). The body is the raw snapshot
		// (application/octet-stream) — up to the API body limit.
		app.post("/v1/project/import", async (request, reply) => {
			const body = request.body;
			if (!Buffer.isBuffer(body) || body.length === 0) {
				return reply.code(400).send({
					error: "invalid-request",
					message: "body must be the raw project snapshot file",
				});
			}
			if (opts.blobStore === undefined || opts.blobStore === null) {
				return reply.code(503).send({ error: "no-blob-store" });
			}
			const tempPath = tempSnapshotPath(
				opts.blobStore.dir,
				`import-${Date.now()}.sqlite`,
			);
			writeFileSync(tempPath, body);
			try {
				const stats = mergeProjectSnapshot(
					opts.db,
					opts.blobStore.dir,
					tempPath,
				);
				addAuditEntry(opts.db, {
					actor: "user",
					action: "project-import",
					params: JSON.stringify(stats),
					resultSummary: `merged ${stats.flows} flow(s) from an uploaded snapshot`,
				});
				// one nudge is enough — the UI refetches the whole list
				emitFlowEvent({ kind: "new", id: 0 });
				return reply.code(200).send(stats);
			} catch (err) {
				return reply.code(400).send({
					error: "invalid-snapshot",
					message: err instanceof Error ? err.message : String(err),
				});
			} finally {
				removeTempFile(tempPath);
			}
		});

		app.get("/v1/flows", async (request, reply) => {
			const parsed = LIST_QUERY.safeParse(request.query);
			if (!parsed.success) {
				return reply
					.code(400)
					.send({ error: "invalid-query", message: parsed.error.message });
			}
			const { q, limit, offset, source, host, target, in_scope } = parsed.data;
			if (q !== undefined) {
				const flows = searchFlows(opts.db, q, { limit, offset });
				return {
					flows: flows.map((f) => serializeFlow(f)),
					total: flows.length,
				};
			}
			const filters = {
				limit,
				offset,
				...(source !== undefined ? { source } : {}),
				...(host !== undefined ? { host } : {}),
				...(target !== undefined ? { target } : {}),
				...(in_scope !== undefined ? { inScope: in_scope } : {}),
			};
			const flows = listFlows(opts.db, filters);
			return {
				flows: flows.map((f) => serializeFlow(f)),
				total: countFlows(opts.db, filters),
			};
		});

		app.get("/v1/flows/:id", async (request, reply) => {
			const id = Number(/** @type {any} */ (request.params).id);
			if (!Number.isInteger(id) || id <= 0) {
				return reply.code(400).send({ error: "invalid-id" });
			}
			const flow = getFlow(opts.db, id);
			if (flow === undefined) {
				return reply.code(404).send({ error: "not-found" });
			}
			return {
				flow: serializeFlow(flow, { includeHeads: true }),
				ws_count: countWsMessages(opts.db, id),
				trailer_count: countFlowTrailers(opts.db, id),
			};
		});

		// The WebSocket messages of an upgraded flow (backlog: WS history).
		// Empty for every other flow, so the UI can call it unconditionally.
		app.get("/v1/flows/:id/ws", async (request, reply) => {
			const id = Number(/** @type {any} */ (request.params).id);
			const parsed = WS_MESSAGES_QUERY.safeParse(request.query);
			if (!Number.isInteger(id) || id <= 0 || !parsed.success) {
				return reply.code(400).send({ error: "invalid-request" });
			}
			if (getFlow(opts.db, id) === undefined) {
				return reply.code(404).send({ error: "not-found" });
			}
			return {
				messages: listWsMessages(opts.db, id, {
					limit: parsed.data.limit,
					offset: parsed.data.offset,
				}).map(serializeWsMessage),
				total: countWsMessages(opts.db, id),
			};
		});

		// The trailer blocks of one exchange (HTTP/2 stage 2). Empty for every
		// other flow, so the UI can call it unconditionally.
		app.get("/v1/flows/:id/trailers", async (request, reply) => {
			const id = Number(/** @type {any} */ (request.params).id);
			const parsed = WS_MESSAGES_QUERY.safeParse(request.query);
			if (!Number.isInteger(id) || id <= 0 || !parsed.success) {
				return reply.code(400).send({ error: "invalid-request" });
			}
			if (getFlow(opts.db, id) === undefined) {
				return reply.code(404).send({ error: "not-found" });
			}
			return {
				trailers: listFlowTrailers(opts.db, id),
				total: countFlowTrailers(opts.db, id),
			};
		});

		app.get("/v1/flows/:id/body", async (request, reply) => {
			const id = Number(/** @type {any} */ (request.params).id);
			const parsed = BODY_QUERY.safeParse(request.query);
			if (!Number.isInteger(id) || id <= 0 || !parsed.success) {
				return reply.code(400).send({ error: "invalid-request" });
			}
			const { side, decoded } = parsed.data;
			if (decoded === true) {
				// the readable view: chunked framing removed, content-encoding
				// undone — what the sender's HttpView shows is still raw
				const flow = getFlow(opts.db, id);
				if (flow === undefined) {
					return reply.code(404).send({ error: "not-found" });
				}
				const { body } = decodedBody(
					flow,
					side,
					getFlowBody(opts.db, opts.blobStore ?? null, id, side),
				);
				return reply
					.code(200)
					.header("content-type", "application/octet-stream")
					.send(body);
			}
			const body = getFlowBody(opts.db, opts.blobStore ?? null, id, side);
			if (body === null) {
				return reply.code(404).send({ error: "not-found" });
			}
			return reply
				.code(200)
				.header("content-type", "application/octet-stream")
				.send(body);
		});

		// The Render preview: the target's document, prepared for display and
		// served with a CSP that keeps it inert (no scripts, opaque origin,
		// no forms, no top navigation). The UI shows it in a sandboxed frame.
		app.get("/v1/flows/:id/render", async (request, reply) => {
			const id = Number(/** @type {any} */ (request.params).id);
			const parsed = BODY_QUERY.safeParse(request.query);
			if (!Number.isInteger(id) || id <= 0 || !parsed.success) {
				return reply.code(400).send({ error: "invalid-request" });
			}
			const { side, meta } = parsed.data;
			const flow = getFlow(opts.db, id);
			if (flow === undefined) {
				return reply.code(404).send({ error: "not-found" });
			}
			const raw = getFlowBody(opts.db, opts.blobStore ?? null, id, side);
			if (raw === null) {
				return reply.code(404).send({ error: "not-found" });
			}
			const { body, contentType } = decodedBody(flow, side, raw);
			const preview = buildPreview({
				body,
				contentType,
				baseUrl: flowBaseUrl(flow),
			});
			if (meta === true) {
				// what the UI needs to decide how to display the preview
				return {
					renderable: preview !== null,
					kind: preview?.kind ?? null,
					contentType: preview?.contentType ?? null,
				};
			}
			if (preview === null) {
				return reply.code(415).send({ error: "not-renderable" });
			}
			return reply
				.code(200)
				.header("content-type", preview.contentType)
				.header("x-content-type-options", "nosniff")
				.header("cache-control", "no-store")
				.header(
					"content-security-policy",
					preview.kind === "image"
						? "sandbox; default-src 'none'"
						: PREVIEW_CSP,
				)
				.send(preview.body);
		});

		app.delete("/v1/flows", async (request, reply) => {
			const parsed = DELETE_FLOWS.safeParse(request.body);
			if (!parsed.success) {
				return reply
					.code(400)
					.send({ error: "invalid-ids", message: parsed.error.message });
			}
			const deleted =
				"all" in parsed.data
					? clearFlows(opts.db)
					: deleteFlows(opts.db, parsed.data.ids);
			return { deleted };
		});

		app.patch("/v1/flows/:id", async (request, reply) => {
			const id = Number(/** @type {any} */ (request.params).id);
			const parsed = ANNOTATIONS.safeParse(request.body);
			if (!Number.isInteger(id) || id <= 0 || !parsed.success) {
				return reply
					.code(400)
					.send({ error: "invalid-request", message: parsed.error?.message });
			}
			const updated = updateFlowAnnotations(opts.db, id, {
				...(parsed.data.tags !== undefined ? { tags: parsed.data.tags } : {}),
				...(parsed.data.notes !== undefined
					? { notes: parsed.data.notes }
					: {}),
				...(parsed.data.in_scope !== undefined
					? { inScope: parsed.data.in_scope }
					: {}),
			});
			if (updated === undefined) {
				return reply.code(404).send({ error: "not-found" });
			}
			return { flow: serializeFlow(updated) };
		});

		app.get("/v1/scope", async () => ({ rules: listScopeRules(opts.db) }));

		app.post("/v1/scope", async (request, reply) => {
			const parsed = SCOPE_INPUT.safeParse(request.body);
			if (!parsed.success) {
				return reply
					.code(400)
					.send({ error: "invalid-scope", message: parsed.error.message });
			}
			const id = addScopeRule(opts.db, {
				kind: parsed.data.kind,
				hostRegex: parsed.data.host_regex,
				pathRegex: parsed.data.path_regex,
				note: parsed.data.note,
			});
			return reply.code(201).send({ id });
		});

		app.patch("/v1/scope/:id", async (request, reply) => {
			const id = Number(/** @type {any} */ (request.params).id);
			const parsed = SCOPE_PATCH.safeParse(request.body);
			if (!Number.isInteger(id) || id <= 0 || !parsed.success) {
				return reply.code(400).send({ error: "invalid-request" });
			}
			const ok = setScopeRuleEnabled(opts.db, id, parsed.data.enabled);
			if (!ok) return reply.code(404).send({ error: "not-found" });
			return { id, enabled: parsed.data.enabled };
		});

		app.delete("/v1/scope/:id", async (request, reply) => {
			const id = Number(/** @type {any} */ (request.params).id);
			if (!Number.isInteger(id) || id <= 0) {
				return reply.code(400).send({ error: "invalid-id" });
			}
			const ok = deleteScopeRule(opts.db, id);
			if (!ok) return reply.code(404).send({ error: "not-found" });
			// pruning: in-scope flows that no longer match any remaining rule
			// (their last include rule is gone) are deleted with their text,
			// findings and links — history and sitemap lose them at once
			const remaining = listScopeRules(opts.db);
			const doomed = listFlows(opts.db, { limit: 1_000_000, inScope: true })
				.filter((f) => !matchScope(remaining, f.host, f.target || "/"))
				.map((f) => f.id);
			let flowsDeleted = 0;
			if (doomed.length > 0) {
				opts.db.transaction(() => {
					flowsDeleted = deleteFlows(opts.db, doomed);
				})();
			}
			return { deleted: 1, flows_deleted: flowsDeleted };
		});

		app.get("/v1/audit", async (request) => {
			const parsed = z
				.object({
					limit: z.coerce.number().int().min(1).max(1000).default(100),
				})
				.safeParse(request.query);
			const limit = parsed.success ? parsed.data.limit : 100;
			return { entries: listAuditEntries(opts.db, limit) };
		});

		app.get("/v1/conn-events", async (request) => {
			const parsed = z
				.object({
					limit: z.coerce.number().int().min(1).max(1000).default(100),
					offset: z.coerce.number().int().min(0).default(0),
				})
				.safeParse(request.query);
			const { limit, offset } = parsed.success
				? parsed.data
				: { limit: 100, offset: 0 };
			return { events: listConnEvents(opts.db, { limit, offset }) };
		});

		app.post("/v1/browser/open", async (request, reply) => {
			if (!opts.browser) {
				return reply.code(501).send({ error: "browser-not-configured" });
			}
			const parsed = BROWSER_OPEN.safeParse(request.body ?? {});
			if (!parsed.success) {
				return reply.code(400).send({ error: "invalid-request" });
			}
			const result = await opts.browser.open(parsed.data.url);
			return reply.code(200).send(result);
		});

		app.get("/v1/browser/tabs", async (_request, reply) => {
			if (!opts.browser) {
				return reply.code(501).send({ error: "browser-not-configured" });
			}
			return { tabs: opts.browser.tabs?.() ?? [] };
		});

		app.get("/v1/browser/events", async (request) => {
			const parsed = z
				.object({
					limit: z.coerce.number().int().min(1).max(1000).default(100),
					flow_id: z.coerce.number().int().positive().optional(),
				})
				.safeParse(request.query);
			const { limit, flow_id: flowId } = parsed.success
				? parsed.data
				: { limit: 100, flow_id: undefined };
			return {
				events: listBrowserEvents(opts.db, {
					limit,
					flowId,
				}),
			};
		});

		app.get("/v1/rules", async () => ({ rules: listRules(opts.db) }));

		app.post("/v1/rules", async (request, reply) => {
			const parsed = RULE_INPUT.safeParse(request.body);
			if (!parsed.success) {
				return reply
					.code(400)
					.send({ error: "invalid-rule", message: parsed.error.message });
			}
			const id = addRule(opts.db, {
				target: parsed.data.target,
				regex: parsed.data.regex,
				replacement: parsed.data.replacement,
			});
			return reply.code(201).send({ id });
		});

		app.patch("/v1/rules/:id", async (request, reply) => {
			const id = Number(/** @type {any} */ (request.params).id);
			const parsed = RULE_PATCH.safeParse(request.body);
			if (!Number.isInteger(id) || id <= 0 || !parsed.success) {
				return reply.code(400).send({ error: "invalid-request" });
			}
			const ok = setRuleEnabled(opts.db, id, parsed.data.enabled);
			if (!ok) return reply.code(404).send({ error: "not-found" });
			return { id, enabled: parsed.data.enabled };
		});

		app.delete("/v1/rules/:id", async (request, reply) => {
			const id = Number(/** @type {any} */ (request.params).id);
			if (!Number.isInteger(id) || id <= 0) {
				return reply.code(400).send({ error: "invalid-id" });
			}
			const ok = deleteRule(opts.db, id);
			if (!ok) return reply.code(404).send({ error: "not-found" });
			return { deleted: 1 };
		});

		if (opts.intercept !== null && opts.intercept !== undefined) {
			const queue = opts.intercept;
			app.get("/v1/intercept", async () => ({
				enabled: queue.enabled,
				items: queue.list(),
			}));

			app.put("/v1/intercept/enabled", async (request, reply) => {
				const parsed = INTERCEPT_TOGGLE.safeParse(request.body);
				if (!parsed.success) {
					return reply.code(400).send({ error: "invalid-request" });
				}
				queue.setEnabled(parsed.data.enabled);
				return { enabled: queue.enabled };
			});

			app.get("/v1/intercept/:id", async (request, reply) => {
				const id = Number(/** @type {any} */ (request.params).id);
				const item = queue.get(id);
				if (item === undefined) {
					return reply.code(404).send({ error: "not-found" });
				}
				return {
					item: {
						id: item.id,
						kind: item.kind,
						meta: item.meta,
						raw_b64: item.raw.toString("base64"),
					},
				};
			});

			app.post("/v1/intercept/:id/forward", async (request, reply) => {
				const id = Number(/** @type {any} */ (request.params).id);
				const parsed = INTERCEPT_FORWARD.safeParse(request.body ?? {});
				if (!Number.isInteger(id) || id <= 0 || !parsed.success) {
					return reply.code(400).send({ error: "invalid-request" });
				}
				const newRaw =
					parsed.data.raw_b64 !== undefined
						? Buffer.from(parsed.data.raw_b64, "base64")
						: null;
				const ok = queue.forward(id, newRaw);
				if (!ok) return reply.code(404).send({ error: "not-found" });
				return { forwarded: 1 };
			});

			app.post("/v1/intercept/:id/drop", async (request, reply) => {
				const id = Number(/** @type {any} */ (request.params).id);
				if (!Number.isInteger(id) || id <= 0) {
					return reply.code(400).send({ error: "invalid-id" });
				}
				const ok = queue.drop(id);
				if (!ok) return reply.code(404).send({ error: "not-found" });
				return { dropped: 1 };
			});
		}

		app.post("/v1/repeater/send", async (request, reply) => {
			const parsed = REPEATER_SEND.safeParse(request.body);
			if (!parsed.success) {
				return reply
					.code(400)
					.send({ error: "invalid-request", message: parsed.error.message });
			}
			const raw = Buffer.from(parsed.data.raw_b64, "base64");
			/** @type {Buffer} */
			let sendBytes = raw;
			const macroIds = parsed.data.macro_ids ?? [];
			if (macroIds.length > 0) {
				try {
					const resolved = await macros.resolve({ raw, macroIds });
					if (resolved.missing.length > 0) {
						return reply
							.code(422)
							.send({ error: "missing-tokens", missing: resolved.missing });
					}
					sendBytes = resolved.raw;
				} catch (err) {
					return sendFailure(reply, err);
				}
			}
			try {
				const result = await sendRaw({
					db: opts.db,
					blobStore: opts.blobStore,
					raw: sendBytes,
					source: "repeater",
					followRedirects: parsed.data.follow_redirects,
					scheme: parsed.data.scheme,
					port: parsed.data.port,
					hooks,
				});
				return {
					flow_id: result.flowId,
					status: result.status,
					res_b64: result.resRaw.toString("base64"),
					hops: result.hops,
				};
			} catch (err) {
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
		});

		app.post("/v1/decode", async (request, reply) => {
			const parsed = DECODE_INPUT.safeParse(request.body);
			if (!parsed.success) {
				return reply
					.code(400)
					.send({ error: "invalid-request", message: parsed.error.message });
			}
			const input = Buffer.from(parsed.data.input_b64, "base64");
			try {
				const { output, json } = transform(
					parsed.data.op,
					parsed.data.direction,
					input,
				);
				return { output_b64: output.toString("base64"), json };
			} catch (err) {
				return reply.code(422).send({
					error: "decode-failed",
					message: err instanceof Error ? err.message : String(err),
				});
			}
		});

		app.post("/v1/intruder/jobs", async (request, reply) => {
			const parsed = INTRUDER_JOB.safeParse(request.body);
			if (!parsed.success) {
				return reply
					.code(400)
					.send({ error: "invalid-request", message: parsed.error.message });
			}
			/** @type {Buffer} */
			let raw = Buffer.from(parsed.data.raw_b64, "base64");
			const macroIds = parsed.data.macro_ids ?? [];
			if (macroIds.length > 0) {
				try {
					const resolved = await macros.resolve({ raw, macroIds });
					if (resolved.missing.length > 0) {
						return reply
							.code(422)
							.send({ error: "missing-tokens", missing: resolved.missing });
					}
					raw = resolved.raw;
				} catch (err) {
					return sendFailure(reply, err);
				}
			}
			try {
				const jobId = intruder.start({
					raw,
					mode: parsed.data.mode,
					payload_sets: parsed.data.payload_sets,
					processors: parsed.data.processors ?? {},
					config: parsed.data.config ?? {},
					match_pattern: parsed.data.match_pattern ?? "",
				});
				const job = intruder.getJob(jobId);
				return reply.code(201).send({ job });
			} catch (err) {
				if (err instanceof IntruderError) {
					const code = err.code === "out-of-scope" ? 403 : 422;
					return reply
						.code(code)
						.send({ error: err.code, message: err.message });
				}
				return reply.code(422).send({
					error: "job-failed",
					message: err instanceof Error ? err.message : String(err),
				});
			}
		});

		app.get("/v1/intruder/jobs", async (request) => {
			const parsed = z
				.object({
					limit: z.coerce.number().int().min(1).max(1000).default(50),
					offset: z.coerce.number().int().min(0).default(0),
				})
				.safeParse(request.query);
			const { limit, offset } = parsed.success
				? parsed.data
				: { limit: 50, offset: 0 };
			return { jobs: intruder.listJobs({ limit, offset }) };
		});

		app.get("/v1/intruder/jobs/:id", async (request, reply) => {
			const id = Number(/** @type {any} */ (request.params).id);
			if (!Number.isInteger(id) || id <= 0) {
				return reply.code(400).send({ error: "invalid-id" });
			}
			const job = intruder.getJob(id);
			if (job === undefined) {
				return reply.code(404).send({ error: "not-found" });
			}
			return { job };
		});

		app.get("/v1/intruder/jobs/:id/results", async (request, reply) => {
			const id = Number(/** @type {any} */ (request.params).id);
			const parsed = INTRUDER_RESULTS_QUERY.safeParse(request.query);
			if (!Number.isInteger(id) || id <= 0 || !parsed.success) {
				return reply.code(400).send({ error: "invalid-request" });
			}
			return {
				results: intruder.listResults(id, {
					limit: parsed.data.limit,
					offset: parsed.data.offset,
					sort: parsed.data.sort,
					order: parsed.data.order,
					matchedOnly: parsed.data.matched_only,
				}),
			};
		});

		app.post("/v1/intruder/jobs/:id/pause", async (request, reply) => {
			const id = Number(/** @type {any} */ (request.params).id);
			if (!Number.isInteger(id) || id <= 0) {
				return reply.code(400).send({ error: "invalid-id" });
			}
			const ok = intruder.pause(id);
			if (!ok) return reply.code(404).send({ error: "not-running" });
			return { job: intruder.getJob(id) };
		});

		app.post("/v1/intruder/jobs/:id/resume", async (request, reply) => {
			const id = Number(/** @type {any} */ (request.params).id);
			if (!Number.isInteger(id) || id <= 0) {
				return reply.code(400).send({ error: "invalid-id" });
			}
			const ok = intruder.resume(id);
			if (!ok) return reply.code(404).send({ error: "not-running" });
			return { job: intruder.getJob(id) };
		});

		app.post("/v1/intruder/jobs/:id/cancel", async (request, reply) => {
			const id = Number(/** @type {any} */ (request.params).id);
			if (!Number.isInteger(id) || id <= 0) {
				return reply.code(400).send({ error: "invalid-id" });
			}
			const ok = intruder.cancel(id);
			if (!ok) return reply.code(404).send({ error: "not-running" });
			return { job: intruder.getJob(id) };
		});

		// --- backlog: the active scanner ----------------------------------
		//
		// The two-step shape is the safety model, not an API quirk: plan first
		// (nothing is sent, the caller gets the request count and the hash),
		// then start with `confirm_hash` — the engine refuses a start whose
		// plan no longer hashes to what the user approved (ADR-7).
		/** @param {import("../tools/scanner/manager.js").ScannerError} err */
		const scannerFailure = (err) =>
			err.code === "out-of-scope"
				? 403
				: err.code === "confirmation-required"
					? 409
					: 422;

		app.post("/v1/scanner/plan", async (request, reply) => {
			const parsed = SCANNER_PLAN_INPUT.safeParse(request.body);
			if (!parsed.success) {
				return reply
					.code(400)
					.send({ error: "invalid-request", message: parsed.error.message });
			}
			try {
				const { plan } = scanner.planScan({
					flowId: parsed.data.flow_id,
					checks: parsed.data.checks,
					points: parsed.data.points,
				});
				return { plan: serializePlan(plan) };
			} catch (err) {
				if (err instanceof ScannerError) {
					return reply
						.code(scannerFailure(err))
						.send({ error: err.code, message: err.message });
				}
				return sendFailure(reply, err);
			}
		});

		app.post("/v1/scanner/scans", async (request, reply) => {
			const parsed = SCANNER_START_INPUT.safeParse(request.body);
			if (!parsed.success) {
				return reply
					.code(400)
					.send({ error: "invalid-request", message: parsed.error.message });
			}
			try {
				const scanId = scanner.start({
					flowId: parsed.data.flow_id,
					checks: parsed.data.checks,
					points: parsed.data.points,
					maxRequests: parsed.data.max_requests,
					confirmHash: parsed.data.confirm_hash,
					config: parsed.data.config,
				});
				const job = scanner.getJob(scanId);
				return reply
					.code(201)
					.send({ scan: job === undefined ? null : serializeScan(job) });
			} catch (err) {
				if (err instanceof ScannerError) {
					const plan =
						"plan" in err
							? serializePlan(
									/** @type {import("../tools/scanner/plan.js").ScanPlan} */ (
										err.plan
									),
								)
							: undefined;
					return reply.code(scannerFailure(err)).send({
						error: err.code,
						message: err.message,
						...(plan === undefined ? {} : { plan }),
					});
				}
				return sendFailure(reply, err);
			}
		});

		app.get("/v1/scanner/scans", async (request) => {
			const parsed = z
				.object({
					limit: z.coerce.number().int().min(1).max(500).default(50),
					offset: z.coerce.number().int().min(0).default(0),
				})
				.safeParse(request.query);
			const { limit, offset } = parsed.success
				? parsed.data
				: { limit: 50, offset: 0 };
			return { scans: scanner.listJobs({ limit, offset }).map(serializeScan) };
		});

		app.get("/v1/scanner/scans/:id", async (request, reply) => {
			const id = Number(/** @type {any} */ (request.params).id);
			if (!Number.isInteger(id) || id <= 0) {
				return reply.code(400).send({ error: "invalid-id" });
			}
			const job = scanner.getJob(id);
			if (job === undefined) {
				return reply.code(404).send({ error: "not-found" });
			}
			return { scan: serializeScan(job) };
		});

		app.get("/v1/scanner/scans/:id/findings", async (request, reply) => {
			const id = Number(/** @type {any} */ (request.params).id);
			const parsed = SCANNER_FINDINGS_QUERY.safeParse(request.query);
			if (!Number.isInteger(id) || id <= 0 || !parsed.success) {
				return reply.code(400).send({ error: "invalid-request" });
			}
			return {
				findings: scanner.listFindings(id, {
					limit: parsed.data.limit,
					offset: parsed.data.offset,
					severity: parsed.data.severity,
				}),
				total: countScanFindings(opts.db, id, {
					...(parsed.data.severity === undefined
						? {}
						: { severity: parsed.data.severity }),
				}),
			};
		});

		app.post("/v1/scanner/scans/:id/cancel", async (request, reply) => {
			const id = Number(/** @type {any} */ (request.params).id);
			if (!Number.isInteger(id) || id <= 0) {
				return reply.code(400).send({ error: "invalid-id" });
			}
			const ok = scanner.cancel(id);
			if (!ok) return reply.code(404).send({ error: "not-running" });
			const job = scanner.getJob(id);
			return { scan: job === undefined ? null : serializeScan(job) };
		});

		// --- backlog: the browser extension bridge ------------------------
		//
		// The extension's MAIN-world hook reports DOM sink assignments the
		// proxy cannot see. Reports are batched, treated as untrusted page
		// data (capped, stored as text) and linked to the flow the page most
		// likely belongs to.
		app.post("/v1/browser/dom-sinks", async (request, reply) => {
			const parsed = DOM_SINKS_INPUT.safeParse(request.body);
			if (!parsed.success) {
				return reply
					.code(400)
					.send({ error: "invalid-request", message: parsed.error.message });
			}
			let stored = 0;
			for (const event of parsed.data.events) {
				const flow =
					event.url === undefined
						? undefined
						: findFlowForUrl(opts.db, event.url);
				addDomSinkEvent(opts.db, {
					sink: event.sink,
					target: event.target,
					pageUrl: event.url,
					value: event.value,
					valueLen: event.value_len,
					truncated: (event.value_len ?? 0) > (event.value?.length ?? 0),
					flowId: flow?.id ?? null,
					tsMs: event.ts,
				});
				stored += 1;
			}
			emitBrowserMessage({ kind: "dom_sinks", count: stored });
			return reply.code(201).send({ stored });
		});

		app.get("/v1/browser/dom-sinks", async (request, reply) => {
			const parsed = DOM_SINKS_QUERY.safeParse(request.query);
			if (!parsed.success) {
				return reply.code(400).send({ error: "invalid-request" });
			}
			const rows = listDomSinkEvents(opts.db, {
				limit: parsed.data.limit,
				offset: parsed.data.offset,
				...(parsed.data.flow_id === undefined
					? {}
					: { flowId: parsed.data.flow_id }),
			});
			return {
				events: rows.map((row) => ({ ...row, truncated: row.truncated === 1 })),
			};
		});

		app.post("/v1/browser/send-to-repeater", async (request, reply) => {
			const parsed = SEND_TO_REPEATER_INPUT.safeParse(request.body);
			if (!parsed.success) {
				return reply.code(400).send({ error: "invalid-request" });
			}
			const flow = findFlowForUrl(opts.db, parsed.data.url);
			if (flow === undefined) {
				return reply.code(404).send({
					error: "no-flow",
					message: `the proxy has not seen ${parsed.data.url} yet`,
				});
			}
			// the UI is listening: it opens the flow in Repeater itself
			emitBrowserMessage({ kind: "send_to_repeater", flow_id: flow.id });
			return { flow_id: flow.id, target: flow.target };
		});

		// --- backlog: OAST (out-of-band interactions) ---------------------
		app.post("/v1/oast/payloads", async (request, reply) => {
			const parsed = OAST_PAYLOAD_INPUT.safeParse(request.body ?? {});
			if (!parsed.success) {
				return reply
					.code(400)
					.send({ error: "invalid-request", message: parsed.error.message });
			}
			const payload = oast.createPayload({
				note: parsed.data.note,
				label: parsed.data.label,
				flowId: parsed.data.flow_id ?? null,
			});
			return reply.code(201).send({ payload });
		});

		app.get("/v1/oast/payloads", async (request) => {
			const parsed = OAST_LIST_QUERY.safeParse(request.query);
			const { limit, offset } = parsed.success
				? parsed.data
				: { limit: 100, offset: 0 };
			return {
				payloads: oast.listPayloads({ limit, offset }),
				base_url: oast.baseUrl,
			};
		});

		app.get("/v1/oast/interactions", async (request, reply) => {
			const parsed = OAST_INTERACTIONS_QUERY.safeParse(request.query);
			if (!parsed.success) {
				return reply.code(400).send({ error: "invalid-request" });
			}
			const rows = oast.listInteractions({
				...(parsed.data.token === undefined
					? {}
					: { token: parsed.data.token }),
				limit: parsed.data.limit,
				offset: parsed.data.offset,
			});
			return {
				interactions: rows.map(serializeOastInteraction),
				total: rows.length,
			};
		});

		app.delete("/v1/oast/interactions", async () => ({
			cleared: oast.clearInteractions(),
		}));

		// --- M10: macros, sitemap, comparer --------------------------------

		app.get("/v1/macros", async () => ({
			macros: macros.list().map(serializeMacro),
		}));

		app.post("/v1/macros", async (request, reply) => {
			const parsed = MACRO_INPUT.safeParse(request.body);
			if (!parsed.success) {
				return reply
					.code(400)
					.send({ error: "invalid-macro", message: parsed.error.message });
			}
			try {
				const id = macros.create({
					name: parsed.data.name,
					raw: Buffer.from(parsed.data.raw_b64, "base64"),
					extractions: parsed.data.extractions ?? [],
					notes: parsed.data.notes,
				});
				const macro = macros.get(id);
				return reply.code(201).send({
					macro: serializeMacro(
						/** @type {import("../store/repo.js").MacroRow} */ (macro),
					),
				});
			} catch (err) {
				return sendFailure(reply, err);
			}
		});

		app.post("/v1/macros/resolve", async (request, reply) => {
			const parsed = MACRO_RESOLVE.safeParse(request.body);
			if (!parsed.success) {
				return reply
					.code(400)
					.send({ error: "invalid-request", message: parsed.error.message });
			}
			try {
				const resolved = await macros.resolve({
					raw: Buffer.from(parsed.data.raw_b64, "base64"),
					macroIds: parsed.data.macro_ids,
				});
				return {
					raw_b64: resolved.raw.toString("base64"),
					tokens: resolved.tokens,
					missing: resolved.missing,
					used: resolved.used,
					runs: resolved.runs,
				};
			} catch (err) {
				return sendFailure(reply, err);
			}
		});

		app.get("/v1/macros/:id", async (request, reply) => {
			const id = Number(/** @type {any} */ (request.params).id);
			if (!Number.isInteger(id) || id <= 0) {
				return reply.code(400).send({ error: "invalid-id" });
			}
			const macro = macros.get(id);
			if (macro === undefined) {
				return reply.code(404).send({ error: "not-found" });
			}
			return { macro: serializeMacro(macro) };
		});

		app.patch("/v1/macros/:id", async (request, reply) => {
			const id = Number(/** @type {any} */ (request.params).id);
			const parsed = MACRO_PATCH.safeParse(request.body);
			if (!Number.isInteger(id) || id <= 0 || !parsed.success) {
				return reply
					.code(400)
					.send({ error: "invalid-request", message: parsed.error?.message });
			}
			try {
				const macro = macros.update(id, {
					...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
					...(parsed.data.raw_b64 !== undefined
						? { raw: Buffer.from(parsed.data.raw_b64, "base64") }
						: {}),
					...(parsed.data.extractions !== undefined
						? { extractions: parsed.data.extractions }
						: {}),
					...(parsed.data.notes !== undefined
						? { notes: parsed.data.notes }
						: {}),
				});
				if (macro === undefined) {
					return reply.code(404).send({ error: "not-found" });
				}
				return { macro: serializeMacro(macro) };
			} catch (err) {
				return sendFailure(reply, err);
			}
		});

		app.delete("/v1/macros/:id", async (request, reply) => {
			const id = Number(/** @type {any} */ (request.params).id);
			if (!Number.isInteger(id) || id <= 0) {
				return reply.code(400).send({ error: "invalid-id" });
			}
			const ok = macros.remove(id);
			if (!ok) return reply.code(404).send({ error: "not-found" });
			return { deleted: 1 };
		});

		app.post("/v1/macros/:id/run", async (request, reply) => {
			const id = Number(/** @type {any} */ (request.params).id);
			if (!Number.isInteger(id) || id <= 0) {
				return reply.code(400).send({ error: "invalid-id" });
			}
			try {
				const result = await macros.run(id);
				return {
					macro: serializeMacro(result.macro),
					tokens: result.tokens,
					missing: result.missing,
					flow_id: result.flowId,
					status: result.status,
				};
			} catch (err) {
				return sendFailure(reply, err);
			}
		});

		app.get("/v1/sitemap", async (request) => {
			const parsed = z
				.object({
					host: z.string().min(1).max(253).optional(),
					in_scope: z
						.enum(["0", "1"])
						.transform((v) => v === "1")
						.optional(),
				})
				.safeParse(request.query);
			const filters = parsed.success
				? {
						...(parsed.data.host !== undefined
							? { host: parsed.data.host }
							: {}),
						...(parsed.data.in_scope !== undefined
							? { inScope: parsed.data.in_scope }
							: {}),
					}
				: {};
			return buildSitemap(listSitemapRows(opts.db, filters));
		});

		app.post("/v1/compare", async (request, reply) => {
			const parsed = COMPARE_INPUT.safeParse(request.body);
			if (!parsed.success) {
				return reply
					.code(400)
					.send({ error: "invalid-request", message: parsed.error.message });
			}
			const a = flowMessage(
				opts.db,
				opts.blobStore ?? null,
				parsed.data.a.flow_id,
				parsed.data.a.side,
			);
			const b = flowMessage(
				opts.db,
				opts.blobStore ?? null,
				parsed.data.b.flow_id,
				parsed.data.b.side,
			);
			if (a === null || b === null) {
				return reply.code(404).send({ error: "not-found" });
			}
			return compareMessages(a, b);
		});

		app.post("/v1/passive/scan", async (request, reply) => {
			const parsed = PASSIVE_SCAN.safeParse(request.body ?? {});
			if (!parsed.success) {
				return reply
					.code(400)
					.send({ error: "invalid-request", message: parsed.error.message });
			}
			const { ids, limit } = parsed.data;
			// newest flows first, complete responses only — passive checks are
			// read-only and never send anything, so this is safe on any host
			/** @type {import("../store/repo.js").FlowRow[]} */
			const flows =
				ids === undefined
					? listFlows(opts.db, { limit }).filter((f) => f.res_head !== null)
					: /** @type {import("../store/repo.js").FlowRow[]} */ (
							ids
								.map((id) => getFlow(opts.db, id))
								.filter((f) => f !== undefined && f.res_head !== null)
						);
			/** @type {Array<{ flow_id: number, findings: unknown[], error?: string }>} */
			const scanned = [];
			for (const flow of /** @type {import("../store/repo.js").FlowRow[]} */ (
				flows
			)) {
				if (flow.res_head === null) continue;
				try {
					const res = parseResponse(flow.res_head);
					let bodyText = "";
					const body = getFlowBody(
						opts.db,
						opts.blobStore ?? null,
						flow.id,
						"res",
					);
					if (body !== null && body.length > 0) {
						// deframe + decompress exactly like the proxy's text recording
						let raw = body;
						if (res.bodyKind === "chunked") raw = unchunk(raw).body;
						const encoding = findHeader(res.headers, "content-encoding") ?? "";
						const decoded = decodeContent(raw, encoding, {
							maxOutputLength: 4 * 1024 * 1024,
						});
						const text = decodeText(decoded.body);
						if (text !== null) bodyText = text;
					}
					const findings = runPassiveChecks(res, bodyText, {
						scheme: flow.scheme === "https" ? "https" : "http",
					});
					savePassiveFindings(opts.db, flow.id, findings);
					scanned.push({ flow_id: flow.id, findings });
				} catch (err) {
					// one bad flow must not abort the whole scan
					scanned.push({
						flow_id: flow.id,
						findings: [],
						error: err instanceof Error ? err.message : String(err),
					});
				}
			}
			return { scanned: scanned.length, results: scanned };
		});

		app.get("/v1/passive/findings", async (request, reply) => {
			const parsed = z
				.object({
					limit: z.coerce.number().int().min(1).max(10000).default(200),
					offset: z.coerce.number().int().min(0).default(0),
					check_id: z.string().min(1).max(64).optional(),
					severity: z.enum(["low", "medium", "high"]).optional(),
				})
				.safeParse(request.query);
			if (!parsed.success) {
				return reply
					.code(400)
					.send({ error: "invalid-request", message: parsed.error.message });
			}
			const { check_id, severity, ...paging } = parsed.data;
			return {
				findings: listPassiveFindings(opts.db, {
					...paging,
					...(check_id !== undefined ? { checkId: check_id } : {}),
					...(severity !== undefined ? { severity } : {}),
				}),
			};
		});

		app.post("/v1/export", async (request, reply) => {
			const parsed = EXPORT_INPUT.safeParse(request.body);
			if (!parsed.success) {
				return reply
					.code(400)
					.send({ error: "invalid-request", message: parsed.error.message });
			}
			const { flow_id, format, scheme } = parsed.data;
			const flow = getFlow(opts.db, flow_id);
			if (flow === undefined) {
				return reply.code(404).send({ error: "not-found" });
			}
			const req = flowMessage(opts.db, opts.blobStore ?? null, flow_id, "req");
			if (req === null) {
				return reply.code(404).send({ error: "not-found" });
			}
			return {
				format,
				code: exportRequest(
					req,
					format,
					// the flow knows its own scheme — the caller only overrides
					scheme !== undefined
						? { scheme }
						: { scheme: flow.scheme === "https" ? "https" : "http" },
				),
			};
		});

		// project snapshot: a self-contained SQLite file (flows + text +
		// findings + inlined blobs) streamed to the browser's save dialog —
		// Burp's "save project to disk". Restore is offline (`bc project
		// restore`); a running engine never swaps its own database.
		app.get("/v1/project/export", async (_request, reply) => {
			if (opts.blobStore === undefined || opts.blobStore === null) {
				return reply.code(503).send({ error: "no-blob-store" });
			}
			const name = snapshotFilename();
			const outPath = tempSnapshotPath(opts.blobStore.dir, name);
			try {
				const stats = exportProjectSnapshot(
					opts.db,
					opts.blobStore.dir,
					outPath,
				);
				addAuditEntry(opts.db, {
					actor: "user",
					action: "project-export",
					params: JSON.stringify({ name, ...stats }),
					resultSummary: `exported project snapshot ${name}`,
				});
			} catch (err) {
				return reply.code(500).send({
					error: "export-failed",
					message: err instanceof Error ? err.message : String(err),
				});
			}
			reply.header("content-disposition", `attachment; filename="${name}"`);
			reply.header("content-type", "application/x-sqlite3");
			return createReadStream(outPath).on("close", () =>
				removeTempFile(outPath),
			);
		});

		/**
		 * @param {ReturnType<HookRegistry["add"]>} h
		 */
		const serializeHook = (h) => ({
			id: h.id,
			name: h.name,
			event: h.event,
			url: h.url,
			include_body: h.includeBody,
			redact_secrets: h.redactSecrets,
			max_bytes: h.maxBytes,
			timeout_ms: h.timeoutMs,
			enabled: h.enabled,
		});

		app.get("/v1/hooks", async () => {
			return { hooks: hooks.list().map(serializeHook) };
		});

		app.post("/v1/hooks", async (request, reply) => {
			const parsed = HOOK_INPUT.safeParse(request.body);
			if (!parsed.success) {
				return reply
					.code(400)
					.send({ error: "invalid-request", message: parsed.error.message });
			}
			const {
				name,
				event,
				url,
				include_body,
				redact_secrets,
				max_bytes,
				timeout_ms,
				enabled,
			} = parsed.data;
			const hook = hooks.add({
				name,
				event,
				url,
				...(include_body !== undefined ? { includeBody: include_body } : {}),
				...(redact_secrets !== undefined
					? { redactSecrets: redact_secrets }
					: {}),
				...(max_bytes !== undefined ? { maxBytes: max_bytes } : {}),
				...(timeout_ms !== undefined ? { timeoutMs: timeout_ms } : {}),
				...(enabled !== undefined ? { enabled } : {}),
			});
			return reply.code(201).send(serializeHook(hook));
		});

		app.patch("/v1/hooks/:id", async (request, reply) => {
			const id = Number(/** @type {any} */ (request.params).id);
			if (!Number.isInteger(id) || id <= 0) {
				return reply.code(400).send({ error: "invalid-id" });
			}
			const parsed = HOOK_PATCH.safeParse(request.body);
			if (!parsed.success) {
				return reply
					.code(400)
					.send({ error: "invalid-request", message: parsed.error.message });
			}
			const d = parsed.data;
			const updated = hooks.update(id, {
				...(d.name !== undefined ? { name: d.name } : {}),
				...(d.event !== undefined ? { event: d.event } : {}),
				...(d.url !== undefined ? { url: d.url } : {}),
				...(d.include_body !== undefined
					? { includeBody: d.include_body }
					: {}),
				...(d.redact_secrets !== undefined
					? { redactSecrets: d.redact_secrets }
					: {}),
				...(d.max_bytes !== undefined ? { maxBytes: d.max_bytes } : {}),
				...(d.timeout_ms !== undefined ? { timeoutMs: d.timeout_ms } : {}),
				...(d.enabled !== undefined ? { enabled: d.enabled } : {}),
			});
			if (updated === undefined) {
				return reply.code(404).send({ error: "not-found" });
			}
			return serializeHook(updated);
		});

		app.delete("/v1/hooks/:id", async (request, reply) => {
			const id = Number(/** @type {any} */ (request.params).id);
			if (!Number.isInteger(id) || id <= 0) {
				return reply.code(400).send({ error: "invalid-id" });
			}
			return hooks.remove(id)
				? { ok: true }
				: reply.code(404).send({ error: "not-found" });
		});

		// ---- chat (M8, read-only) ------------------------------------------

		const CHAT_SESSION_INPUT = z.object({
			title: z.string().max(200).optional(),
		});
		const CHAT_MESSAGE_INPUT = z.object({
			content: z.string().min(1).max(16384),
			pinned_flow_ids: z.array(z.number().int().positive()).max(5).optional(),
		});
		// NIM ids look like "z-ai/glm-5.3-flash", Ollama like "qwen3:8b"
		const CHAT_MODEL_INPUT = z.object({
			model: z
				.string()
				.min(1)
				.max(200)
				.regex(/^[A-Za-z0-9._@:/-]+$/),
			provider: z.enum(["nim", "local", "cloudflare"]).optional(),
		});
		/** REST is snake_case, the manager is camelCase — one explicit mapping. */
		const toSendMessage = (
			/** @type {{ content: string, pinned_flow_ids?: number[] }} */ data,
		) => ({ content: data.content, pinnedFlowIds: data.pinned_flow_ids });

		/**
		 * One agent task for JSON. Usage stays a parsed object when present.
		 * @param {import("../store/repo.js").AgentTaskRow} task
		 * @returns {Record<string, unknown>}
		 */
		function serializeAgentTask(task) {
			return {
				id: task.id,
				goal: task.goal,
				status: task.status,
				steps_used: task.steps_used,
				step_limit: task.step_limit,
				result: task.result,
				error: task.error,
				usage: task.usage === null ? null : JSON.parse(task.usage),
				created_ms: task.created_ms,
				finished_ms: task.finished_ms,
			};
		}

		app.get("/v1/chat/provider", async () => chat.describeProvider());

		app.get("/v1/chat/providers", async () => ({
			current: chat.describeProvider(),
			available: chat.providerAvailability(),
		}));

		app.get("/v1/chat/models", async (request, reply) => {
			const q = /** @type {any} */ (request.query);
			const requested = /** @type {any} */ (q?.provider);
			const current = chat.getProvider()?.id;
			const kind =
				requested === "nim" ||
				requested === "local" ||
				requested === "cloudflare"
					? requested
					: (current ?? "nim");
			try {
				return {
					provider: kind,
					models: await chat.listProviderModels(kind),
				};
			} catch (err) {
				if (err instanceof ChatError) {
					return reply
						.code(503)
						.send({ error: err.code, message: err.message });
				}
				return reply.code(502).send({
					error: "model-list-failed",
					message: String(err).slice(0, 200),
				});
			}
		});

		// ---- M11: write mode + confirmations --------------------------------
		const CHAT_MODE_INPUT = z.object({
			mode: z.enum(["readonly", "write"]),
		});
		app.put("/v1/chat/sessions/:id/mode", async (request, reply) => {
			const id = Number(/** @type {any} */ (request.params).id);
			if (!Number.isInteger(id) || id <= 0) {
				return reply.code(400).send({ error: "invalid-id" });
			}
			const parsed = CHAT_MODE_INPUT.safeParse(request.body ?? {});
			if (!parsed.success) {
				return reply
					.code(400)
					.send({ error: "invalid-request", message: parsed.error.message });
			}
			const updated = setChatSessionMode(opts.db, id, parsed.data.mode);
			if (updated === undefined) {
				return reply.code(404).send({ error: "not-found" });
			}
			addAuditEntry(opts.db, {
				actor: "user",
				action: "chat-mode-set",
				params: JSON.stringify({ session_id: id, mode: parsed.data.mode }),
				resultSummary: parsed.data.mode,
			});
			return { session: updated };
		});

		app.get("/v1/chat/sessions/:id/confirmations", async (request, reply) => {
			const id = Number(/** @type {any} */ (request.params).id);
			if (!Number.isInteger(id) || id <= 0) {
				return reply.code(400).send({ error: "invalid-id" });
			}
			return { confirmations: chat.listConfirmations(id) };
		});

		app.post("/v1/chat/confirmations/:id/decision", async (request, reply) => {
			const id = String(/** @type {any} */ (request.params).id);
			const parsed = z
				.object({ approved: z.boolean() })
				.safeParse(request.body ?? {});
			if (!parsed.success) {
				return reply
					.code(400)
					.send({ error: "invalid-request", message: parsed.error.message });
			}
			const resolved = chat.decideConfirmation(id, parsed.data.approved);
			if (!resolved) {
				return reply.code(404).send({ error: "not-found" });
			}
			return { ok: true };
		});

		app.put("/v1/chat/model", async (request, reply) => {
			const parsed = CHAT_MODEL_INPUT.safeParse(request.body ?? {});
			if (!parsed.success) {
				return reply
					.code(400)
					.send({ error: "invalid-request", message: parsed.error.message });
			}
			const current = chat.getProvider()?.id;
			const kind =
				/** @type {import("../../agent/providers/index.js").ProviderKind} */ (
					parsed.data.provider ?? current ?? "nim"
				);
			try {
				return { provider: chat.setProvider(kind, parsed.data.model) };
			} catch (err) {
				if (err instanceof ChatError) {
					return reply
						.code(503)
						.send({ error: err.code, message: err.message });
				}
				throw err;
			}
		});

		app.post("/v1/chat/sessions", async (request, reply) => {
			const parsed = CHAT_SESSION_INPUT.safeParse(request.body ?? {});
			if (!parsed.success) {
				return reply
					.code(400)
					.send({ error: "invalid-request", message: parsed.error.message });
			}
			const session = chat.createSession({ title: parsed.data.title });
			return reply.code(201).send({ session });
		});

		app.get("/v1/chat/sessions", async () => ({
			sessions: chat.listSessions(),
		}));

		app.get("/v1/chat/sessions/:id", async (request, reply) => {
			const id = Number(/** @type {any} */ (request.params).id);
			if (!Number.isInteger(id) || id <= 0) {
				return reply.code(400).send({ error: "invalid-id" });
			}
			try {
				return chat.getSession(id);
			} catch (err) {
				if (err instanceof ChatError && err.code === "session-not-found") {
					return reply.code(404).send({ error: "not-found" });
				}
				throw err;
			}
		});

		app.delete("/v1/chat/sessions/:id", async (request, reply) => {
			const id = Number(/** @type {any} */ (request.params).id);
			if (!Number.isInteger(id) || id <= 0) {
				return reply.code(400).send({ error: "invalid-id" });
			}
			return chat.deleteSession(id)
				? { ok: true }
				: reply.code(404).send({ error: "not-found" });
		});

		// --- Multi-step agent tasks (post-MVP backlog, ADR-20) ---
		const AGENT_TASK_INPUT = z.object({
			goal: z.string().min(1).max(4096),
			step_limit: z.number().int().min(1).max(100).optional(),
		});

		app.post("/v1/agent/tasks", async (request, reply) => {
			const parsed = AGENT_TASK_INPUT.safeParse(request.body);
			if (!parsed.success) {
				return reply
					.code(400)
					.send({ error: "invalid-request", message: parsed.error.message });
			}
			try {
				const task = agentTasks.createTask(
					parsed.data.goal,
					parsed.data.step_limit,
				);
				return reply.code(201).send({ task: serializeAgentTask(task) });
			} catch (err) {
				if (
					err instanceof AgentTaskError &&
					err.code === "llm-not-configured"
				) {
					return reply.code(503).send({ error: "llm-not-configured" });
				}
				throw err;
			}
		});

		app.get("/v1/agent/tasks", async () => ({
			tasks: agentTasks.listTasks().map(serializeAgentTask),
		}));

		app.get("/v1/agent/tasks/:id", async (request, reply) => {
			const id = Number(/** @type {any} */ (request.params).id);
			if (!Number.isInteger(id) || id <= 0) {
				return reply.code(400).send({ error: "invalid-id" });
			}
			const task = agentTasks.getTask(id);
			if (task === undefined) {
				return reply.code(404).send({ error: "not-found" });
			}
			return {
				task: serializeAgentTask(task),
				steps: listAgentSteps(opts.db, id),
			};
		});

		app.post("/v1/agent/tasks/:id/cancel", async (request, reply) => {
			const id = Number(/** @type {any} */ (request.params).id);
			if (!Number.isInteger(id) || id <= 0) {
				return reply.code(400).send({ error: "invalid-id" });
			}
			const ok = agentTasks.cancelTask(id);
			if (!ok) {
				return reply.code(404).send({ error: "not-found" });
			}
			const task = agentTasks.getTask(id);
			return {
				task: task === undefined ? undefined : serializeAgentTask(task),
			};
		});

		app.delete("/v1/agent/tasks/:id", async (request, reply) => {
			const id = Number(/** @type {any} */ (request.params).id);
			if (!Number.isInteger(id) || id <= 0) {
				return reply.code(400).send({ error: "invalid-id" });
			}
			return agentTasks.deleteTask(id)
				? { ok: true }
				: reply.code(404).send({ error: "not-found" });
		});

		// Send a message and stream the agent run as Server-Sent Events.
		// Event names match the ChatEvent types; every data payload is JSON.
		app.post("/v1/chat/sessions/:id/messages", async (request, reply) => {
			const id = Number(/** @type {any} */ (request.params).id);
			if (!Number.isInteger(id) || id <= 0) {
				return reply.code(400).send({ error: "invalid-id" });
			}
			const parsed = CHAT_MESSAGE_INPUT.safeParse(request.body);
			if (!parsed.success) {
				return reply
					.code(400)
					.send({ error: "invalid-request", message: parsed.error.message });
			}
			if (!chat.configured()) {
				return reply.code(503).send({
					error: "llm-not-configured",
					message:
						"no LLM provider configured (set BC_LLM_PROVIDER + NVIDIA_API_KEY, or BC_LLM_PROVIDER=local + BC_LOCAL_MODEL)",
				});
			}
			// 404 must be a normal JSON reply — after the SSE hijack there is
			// no status code anymore, only event streams
			try {
				chat.getSession(id);
			} catch (err) {
				if (err instanceof ChatError && err.code === "session-not-found") {
					return reply.code(404).send({ error: "not-found" });
				}
				throw err;
			}
			reply.hijack();
			reply.raw.writeHead(200, {
				"content-type": "text/event-stream",
				"cache-control": "no-cache",
				connection: "keep-alive",
				"x-accel-buffering": "no",
			});
			let finished = false;
			const controller = new AbortController();
			/** @param {string} event @param {unknown} data */
			const send = (event, data) => {
				if (!finished) {
					reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
				}
			};
			// client-gone detection must watch the RESPONSE stream: since Node
			// 13, `request.raw` "close" fires as soon as the (small) POST body
			// is consumed — listening there aborted every request mid-run
			// before the model produced a single token. `reply.raw` close fires
			// on a dropped connection (and on our own end(), guarded above).
			reply.raw.on("close", () => {
				if (!finished) controller.abort();
			});
			try {
				await chat.sendMessage(id, toSendMessage(parsed.data), {
					onEvent: (event) => send(event.type, event),
					signal: controller.signal,
				});
			} catch (err) {
				if (err instanceof ChatError) {
					send("error", { code: err.code, message: err.message });
				} else {
					send("error", {
						code: "chat-failed",
						message: err instanceof Error ? err.message : String(err),
					});
				}
			} finally {
				finished = true;
				reply.raw.end();
			}
		});

		app.get("/v1/events", { websocket: true }, (socket) => {
			/** @param {unknown} payload */
			const forward = (payload) => {
				if (socket.readyState === 1) socket.send(JSON.stringify(payload));
			};
			socket.send(JSON.stringify({ type: "hello" }));
			/** @param {Record<string, unknown>} payload */
			const onFlow = (payload) => forward({ type: "flow", ...payload });
			/** @param {Record<string, unknown>} payload */
			const onConn = (payload) => forward({ type: "conn_event", ...payload });
			/** @param {Record<string, unknown>} payload */
			const onIntercept = (payload) =>
				forward({ type: "intercept", ...payload });
			/** @param {Record<string, unknown>} payload */
			const onIntruder = (payload) => forward({ type: "intruder", ...payload });
			/** @param {Record<string, unknown>} payload */
			const onHook = (payload) => forward({ type: "hook", ...payload });
			/** @param {Record<string, unknown>} payload */
			const onWsMessage = (payload) =>
				forward({ type: "ws_message", ...payload });
			/** @param {Record<string, unknown>} payload */
			const onScanner = (payload) => forward({ type: "scanner", ...payload });
			/** @param {Record<string, unknown>} payload */
			const onOast = (payload) => forward({ type: "oast", ...payload });
			/** @param {Record<string, unknown>} payload */
			const onBrowser = (payload) => forward({ type: "browser", ...payload });
			/** @param {Record<string, unknown>} payload */
			const onAgent = (payload) => forward({ type: "agent", ...payload });
			bus.on("flow", onFlow);
			bus.on("conn_event", onConn);
			bus.on("intercept", onIntercept);
			bus.on("intruder", onIntruder);
			bus.on("hook", onHook);
			bus.on("ws_message", onWsMessage);
			bus.on("scanner", onScanner);
			bus.on("oast", onOast);
			bus.on("browser", onBrowser);
			bus.on("agent", onAgent);
			// detach when the socket goes away — otherwise dead sockets pile up
			socket.on("close", () => {
				bus.off("flow", onFlow);
				bus.off("conn_event", onConn);
				bus.off("intercept", onIntercept);
				bus.off("intruder", onIntruder);
				bus.off("hook", onHook);
				bus.off("ws_message", onWsMessage);
				bus.off("scanner", onScanner);
				bus.off("oast", onOast);
				bus.off("browser", onBrowser);
				bus.off("agent", onAgent);
			});
		});
	});

	return app;
}
