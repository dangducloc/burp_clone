// Materialization for the chat write tool.
//
// `send_request` still has exactly one model-facing tool and one safety
// pipeline. This module adds the engine-side half of a structured baseline
// mode: the model names a recorded flow and a mutation, and the engine turns
// that into the exact bytes that will be confirmed, hashed, approved and sent.

import { findHeadEnd, parseRequest } from "../http/parser.js";
import { serialize, syncContentLength } from "../http/serializer.js";
import { decodeText } from "../store/blobs.js";
import { getFlow, getFlowBody } from "../store/repo.js";
import { extractInsertionPoints, renderProbe } from "../tools/scanner/plan.js";
import { documentBaseUrl, extractForms, selectForm } from "./context.js";

/** @typedef {import("better-sqlite3").Database} Database */
/** @typedef {{ db: Database, blobStore: import("../store/blobs.js").BlobStore | null }} ToolCtx */

const MAX_RAW_BYTES = 4 * 1024 * 1024;
const EOL_CRLF = Buffer.from("\r\n", "latin1");
const CREDENTIAL_HEADERS = new Set([
	"cookie",
	"authorization",
	"proxy-authorization",
]);

/**
 * A successful materialization: final wire bytes plus the routing hints that
 * were derived from the recorded flow or selected form action.
 * @typedef {{
 *   raw: Buffer,
 *   scheme: "http" | "https",
 *   port: number | undefined,
 *   timeoutMs: number,
 *   sourceFlowId?: number,
 *   mutation?: unknown,
 * }} ResolvedWrite
 */

/**
 * Final bytes before timeout/source metadata are attached.
 * @typedef {{ raw: Buffer, scheme: "http" | "https", port?: number }} MaterializedWrite
 */

/**
 * A refusal before the write gate. None of these create a confirmation.
 * @typedef {{ code: string, message: string }} WriteRefusal
 */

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
 * Reconstructs one complete stored request. A missing head terminator is
 * repaired only for the replay copy; the stored flow stays immutable.
 * @param {ToolCtx} ctx
 * @param {number} flowId
 * @returns {{ flow: import("../store/repo.js").FlowRow, raw: Buffer } | WriteRefusal}
 */
function baselineRequest(ctx, flowId) {
	const flow = getFlow(ctx.db, flowId);
	if (flow === undefined)
		return refusal("baseline-not-found", `no flow ${flowId}`);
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

/**
 * Replaces the first header with this name (case-insensitive), preserving its
 * original name casing. Missing headers are appended with CRLF.
 * @param {import("../http/model.js").HeaderLine[]} headers
 * @param {string} name
 * @param {string} value
 * @returns {import("../http/model.js").HeaderLine[]}
 */
function replaceHeader(headers, name, value) {
	const index = headers.findIndex(
		(header) => header.name.toLowerCase() === name.toLowerCase(),
	);
	const prefix =
		index === -1
			? name
			: (headers[index]?.raw.toString("latin1").split(":")[0] ?? name);
	const line = Buffer.from(`${prefix}: ${value}`, "latin1");
	if (index === -1) {
		return [...headers, { raw: line, eol: EOL_CRLF, name, value }];
	}
	return headers.map((header, i) =>
		i === index ? { ...header, raw: line, name, value } : header,
	);
}

/**
 * Encodes a replacement according to its insertion context. Query and form
 * values must not be able to introduce a new parameter; JSON values must not
 * be able to terminate their string.
 * @param {import("../tools/scanner/plan.js").InsertionPoint} point
 * @param {string} value
 * @returns {string}
 */
function encodePointValue(point, value) {
	if (point.location === "json") {
		return JSON.stringify(value).slice(1, -1);
	}
	if (point.location === "query" || point.location === "body") {
		// URLSearchParams matches form encoding, including apostrophes.
		return new URLSearchParams({ v: value }).toString().slice(2);
	}
	if (/[\r\n]/.test(value)) {
		throw new Error("header value contains CR or LF");
	}
	return value;
}

/**
 * Applies a point mutation to the exact baseline bytes, then resyncs framing.
 * @param {Buffer} raw
 * @param {{ point_id: string, value: string }} mutation
 * @returns {Buffer | WriteRefusal}
 */
function applyPointMutation(raw, mutation) {
	const point = extractInsertionPoints(raw).find(
		(candidate) => candidate.id === mutation.point_id,
	);
	if (point === undefined) {
		return refusal(
			"mutation-target-not-found",
			`no point ${mutation.point_id}`,
		);
	}
	try {
		return renderProbe(raw, point, encodePointValue(point, mutation.value));
	} catch (error) {
		return refusal(
			"invalid-mutation-value",
			error instanceof Error ? error.message : String(error),
		);
	}
}

/**
 * Replaces every submitted form control with its captured default, then
 * applies the model's named overrides. Unknown overrides are refused rather
 * than silently added to the wire body.
 * @param {import("./context.js").FormInfo} form
 * @param {Record<string, string> | undefined} overrides
 * @returns {{ values: Record<string, string> } | WriteRefusal}
 */
function formValues(form, overrides) {
	/** @type {Record<string, string>} */
	const values = {};
	for (const field of form.fields) {
		if (field.name === "" || field.name in values) continue;
		values[field.name] = field.default_value ?? "";
	}
	for (const [name, value] of Object.entries(overrides ?? {})) {
		if (!(name in values)) {
			return refusal("unknown-form-field", `unknown field ${name}`);
		}
		values[name] = value;
	}
	return { values };
}

/**
 * Rebuilds an HTML form submission from the captured page and baseline
 * request. Ambient session headers are retained only for the same origin;
 * a cross-origin form action never inherits credentials.
 * @param {ToolCtx} ctx
 * @param {import("../store/repo.js").FlowRow} flow
 * @param {Buffer} raw
 * @param {{ action?: string, form_index?: number, values?: Record<string, string> }} mutation
 * @returns {{ raw: Buffer, scheme: "http" | "https", port: number } | WriteRefusal}
 */
function applyFormMutation(ctx, flow, raw, mutation) {
	const resBody = getFlowBody(ctx.db, ctx.blobStore, flow.id, "res");
	if (resBody === null) {
		return refusal(
			"baseline-response-unavailable",
			`flow ${flow.id} response unavailable`,
		);
	}
	const baseUrl = documentBaseUrl(flow);
	const forms = extractForms(decodeText(resBody) ?? "", baseUrl, {
		includeValues: true,
	});
	const form = selectForm(forms, mutation);
	if (form === null) {
		return refusal(
			"form-not-found",
			mutation.action
				? `no form action ${mutation.action}`
				: "ambiguous form; pass action or form_index",
		);
	}
	if (form.enctype !== "application/x-www-form-urlencoded") {
		return refusal("unsupported-form-enctype", `enctype ${form.enctype}`);
	}
	const resolvedValues = formValues(form, mutation.values);
	if ("code" in resolvedValues) return resolvedValues;
	const values = resolvedValues.values;

	const actionUrl = new URL(form.resolved_action, baseUrl);
	const method = form.method.toUpperCase();
	if (method !== "GET" && method !== "POST") {
		return refusal("unsupported-form-method", `method ${method}`);
	}
	const params = new URLSearchParams(values);
	/** @type {Buffer} */
	let body;
	if (method === "GET") {
		actionUrl.search = params.toString();
		body = Buffer.alloc(0);
	} else {
		body = Buffer.from(params.toString(), "utf8");
	}

	const baseline = parseRequest(raw, { defaultBody: "until-close" });
	const sameOrigin = actionUrl.origin === new URL(baseUrl).origin;
	let headers = baseline.headers.filter(
		(header) => header.name.toLowerCase() !== "transfer-encoding",
	);
	if (!sameOrigin) {
		headers = headers.filter(
			(header) => !CREDENTIAL_HEADERS.has(header.name.toLowerCase()),
		);
	}
	if (method === "GET") {
		headers = headers.filter(
			(header) => header.name.toLowerCase() !== "content-type",
		);
	} else {
		headers = replaceHeader(
			headers,
			"Content-Type",
			"application/x-www-form-urlencoded",
		);
	}
	const defaultPort = actionUrl.protocol === "https:" ? 443 : 80;
	const port = actionUrl.port === "" ? defaultPort : Number(actionUrl.port);
	const hostHeader =
		actionUrl.port === "" || Number(actionUrl.port) === defaultPort
			? actionUrl.hostname
			: `${actionUrl.hostname}:${actionUrl.port}`;
	headers = replaceHeader(headers, "Host", hostHeader);
	const version = baseline.version === "" ? "HTTP/1.1" : baseline.version;
	const target = `${actionUrl.pathname}${actionUrl.search}`;
	/** @type {import("../http/model.js").HttpHead} */
	const head = {
		kind: "request",
		startLine: {
			raw: Buffer.from(`${method} ${target} ${version}`, "latin1"),
			eol: baseline.startLine.eol.length ? baseline.startLine.eol : EOL_CRLF,
		},
		headers,
		finalEol: baseline.finalEol.length ? baseline.finalEol : EOL_CRLF,
		bodyRaw: body,
		bodyKind: "content-length",
		contentLength: body.length,
		headEnd: 0,
		end: 0,
		warnings: [],
	};
	const materialized = syncContentLength(serialize(head), {
		addIfMissing: true,
	});
	const parsed = parseRequest(materialized, { defaultBody: "until-close" });
	if (parsed.warnings.includes("malformed-request-line")) {
		return { code: "baseline-invalid", message: "materialized form request" };
	}
	return {
		raw: materialized,
		scheme: actionUrl.protocol === "https:" ? "https" : "http",
		port,
	};
}

/**
 * Turns a validated `send_request` union into exact wire bytes. Raw mode is
 * unchanged; baseline mode reads the original flow and applies one mutation.
 * @param {ToolCtx} ctx
 * @param {unknown} args
 * @returns {ResolvedWrite | WriteRefusal}
 */
export function resolveSendRequest(ctx, args) {
	const input = /** @type {any} */ (args);
	if (input?.mode === "flow_baseline") {
		const baseline = baselineRequest(ctx, Number(input.flow_id));
		if ("code" in baseline) return baseline;
		/** @type {MaterializedWrite | WriteRefusal} */
		let materialized;
		if (input.mutation?.op === "set_form") {
			materialized = applyFormMutation(
				ctx,
				baseline.flow,
				baseline.raw,
				input.mutation,
			);
		} else {
			const mutated = applyPointMutation(baseline.raw, input.mutation);
			materialized =
				"code" in mutated
					? mutated
					: {
							raw: mutated,
							scheme: baseline.flow.scheme === "https" ? "https" : "http",
							port: baseline.flow.port,
						};
		}
		if ("code" in materialized) return materialized;
		return {
			raw: materialized.raw,
			scheme: materialized.scheme,
			port: materialized.port,
			timeoutMs: input.timeout_ms ?? 10000,
			sourceFlowId: baseline.flow.id,
			mutation: input.mutation,
		};
	}
	if (typeof input?.request_b64 === "string") {
		const raw = Buffer.from(input.request_b64, "base64");
		if (raw.length > MAX_RAW_BYTES) {
			return { code: "request-too-large", message: "request exceeds 4 MiB" };
		}
		return {
			raw,
			scheme: input.scheme ?? "http",
			port: input.port,
			timeoutMs: input.timeout_ms ?? 10000,
		};
	}
	return {
		code: "invalid-send-request",
		message: "expected raw request_b64 or flow_baseline mode",
	};
}

/**
 * Human-facing summary of the exact bytes a confirmation covers: request
 * line + Host, with the full head available for the confirmation card.
 * Lenient by design — malformed requests must still render what will fly.
 * @param {Buffer} raw
 * @param {{ scheme: "http" | "https", port?: number }} args
 * @returns {{ requestLine: string, host: string, scheme: string, port: number | undefined, head: string }}
 */
export function previewOf(raw, args) {
	const text = raw.toString("latin1");
	const head = text.split("\r\n\r\n")[0] ?? "";
	const lines = head.split("\r\n");
	const requestLine = lines[0] ?? "";
	const hostLine = lines.find((x) => /^host:/i.test(x));
	return {
		requestLine,
		host: hostLine?.slice(5).trim() ?? "",
		scheme: args.scheme,
		port: args.port,
		head: head.slice(0, 4096),
	};
}
