// Endpoint context for the MCP probing tools.
//
// `get_response` gives the model raw bytes; that is right for evidence, but it
// forces small models to re-derive HTML semantics (form method/action/fields)
// from markup. This module extracts the small, structured facts a probe needs
// while deliberately omitting captured values: the engine still reads those
// from the original flow when it materializes a mutation.

import { decodeText } from "../../store/blobs.js";
import { getFlow, getFlowBody } from "../../store/repo.js";
import { extractInsertionPoints } from "./points.js";

/** @typedef {import("better-sqlite3").Database} Database */
/** @typedef {{ db: Database, blobStore: import("../../store/blobs.js").BlobStore | null }} ToolCtx */
/** @typedef {{ name: string, type: string, required: boolean, value_present: boolean, default_value?: string, options?: number }} FormField */
/** @typedef {{ index: number, method: string, action: string, resolved_action: string, enctype: string, fields: FormField[] }} FormInfo */

const MAX_FORMS = 10;
const MAX_FIELDS = 50;
const MAX_POINTS = 50;

/**
 * Decodes the small set of entities form markup normally uses. Numeric forms
 * are included so `&#47;` in an action does not evade the selector.
 * @param {string} value
 * @returns {string}
 */
function decodeEntities(value) {
	return value.replace(/&(#x?[0-9a-f]+|[a-z#0-9]+);/gi, (entity, body) => {
		const lower = String(body).toLowerCase();
		if (lower === "amp") return "&";
		if (lower === "lt") return "<";
		if (lower === "gt") return ">";
		if (lower === "quot") return '"';
		if (lower === "apos") return "'";
		if (lower.startsWith("#x")) {
			const code = Number.parseInt(lower.slice(2), 16);
			return Number.isFinite(code) ? String.fromCodePoint(code) : entity;
		}
		if (lower.startsWith("#")) {
			const code = Number.parseInt(lower.slice(1), 10);
			return Number.isFinite(code) ? String.fromCodePoint(code) : entity;
		}
		return entity;
	});
}

/**
 * Comments/script/style are not controls; remove them before scanning.
 * @param {string} html
 * @returns {string}
 */
function stripNonControls(html) {
	return html
		.replaceAll(/<!--[\s\S]*?-->/g, " ")
		.replaceAll(/<script\b[\s\S]*?<\/script>/gi, " ")
		.replaceAll(/<style\b[\s\S]*?<\/style>/gi, " ");
}

/**
 * Parses one start tag's attributes. Values may be double-quoted, single-
 * quoted, unquoted, or boolean; names are lower-cased for lookups.
 * @param {string} text - attributes only, without the tag name or brackets
 * @returns {Record<string, string | boolean>}
 */
function parseAttributes(text) {
	/** @type {Record<string, string | boolean>} */
	const out = {};
	const rx =
		/([:A-Za-z_][-.:\w]*)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
	for (const match of text.matchAll(rx)) {
		const name = (match[1] ?? "").toLowerCase();
		if (name === "") continue;
		const quoted = match[2];
		const single = match[3];
		const bare = match[4];
		out[name] =
			quoted !== undefined
				? decodeEntities(quoted)
				: single !== undefined
					? decodeEntities(single)
					: bare !== undefined
						? decodeEntities(bare)
						: true;
	}
	return out;
}

/**
 * The URL a relative form action resolves against. Only the document path is
 * used; its query does not affect relative resolution.
 * @param {import("../../store/repo.js").FlowRow} flow
 * @returns {string}
 */
export function documentBaseUrl(flow) {
	const authority =
		flow.port === 80 || flow.port === 443
			? flow.host
			: `${flow.host}:${flow.port}`;
	const path = flow.target.split("?")[0] ?? "/";
	return `${flow.scheme}://${authority}${path.startsWith("/") ? path : `/${path}`}`;
}

/**
 * Resolves an action; empty submits to the current URL, like a browser.
 * @param {string} action
 * @param {string} baseUrl
 * @returns {string}
 */
function resolveAction(action, baseUrl) {
	try {
		return new URL(action === "" ? baseUrl : action, baseUrl).href;
	} catch {
		return action;
	}
}

/**
 * Extracts `input` controls. The browser only submits checked checkboxes and
 * radios, and only named non-disabled controls; those rules are enforced here
 * so the model does not invent fields that a real submission would omit.
 * @param {string} fragment
 * @returns {Array<{ name: string, type: string, required: boolean, default_value: string, value_present: boolean }>}
 */
function inputFields(fragment) {
	/** @type {Array<{ name: string, type: string, required: boolean, default_value: string, value_present: boolean }>} */
	const fields = [];
	for (const match of fragment.matchAll(/<input\b([^>]*)>/gi)) {
		const attrs = parseAttributes(match[1] ?? "");
		const name = typeof attrs.name === "string" ? attrs.name : "";
		const type = (
			typeof attrs.type === "string" ? attrs.type : "text"
		).toLowerCase();
		if (name === "" || attrs.disabled === true) continue;
		if (type === "file" || type === "image") continue;
		if ((type === "checkbox" || type === "radio") && attrs.checked !== true) {
			continue;
		}
		const value = typeof attrs.value === "string" ? attrs.value : "";
		fields.push({
			name,
			type,
			required: attrs.required === true,
			default_value: value,
			value_present: value !== "",
		});
	}
	return fields;
}

/**
 * Extracts `textarea` controls; text content is the default value.
 * @param {string} fragment
 * @returns {Array<{ name: string, type: string, required: boolean, default_value: string, value_present: boolean }>}
 */
function textareaFields(fragment) {
	/** @type {Array<{ name: string, type: string, required: boolean, default_value: string, value_present: boolean }>} */
	const fields = [];
	for (const match of fragment.matchAll(
		/<textarea\b([^>]*)>([\s\S]*?)<\/textarea>/gi,
	)) {
		const attrs = parseAttributes(match[1] ?? "");
		const name = typeof attrs.name === "string" ? attrs.name : "";
		if (name === "" || attrs.disabled === true) continue;
		const value = decodeEntities(match[2] ?? "");
		fields.push({
			name,
			type: "textarea",
			required: attrs.required === true,
			default_value: value,
			value_present: value !== "",
		});
	}
	return fields;
}

/**
 * Extracts `select` controls and their selected option. A multi-select is
 * represented by its first selected value; multi-value submissions are not a
 * Phase 1 probe target.
 * @param {string} fragment
 * @returns {Array<{ name: string, type: string, required: boolean, default_value: string, value_present: boolean, options: number }>}
 */
function selectFields(fragment) {
	/** @type {Array<{ name: string, type: string, required: boolean, default_value: string, value_present: boolean, options: number }>} */
	const fields = [];
	for (const match of fragment.matchAll(
		/<select\b([^>]*)>([\s\S]*?)<\/select>/gi,
	)) {
		const attrs = parseAttributes(match[1] ?? "");
		const name = typeof attrs.name === "string" ? attrs.name : "";
		if (name === "" || attrs.disabled === true) continue;
		const options = [
			...(match[2] ?? "").matchAll(/<option\b([^>]*)>([\s\S]*?)<\/option>/gi),
		];
		const selected =
			options.find(
				(option) => parseAttributes(option[1] ?? "").selected === true,
			) ?? options[0];
		if (selected === undefined) continue;
		const optionAttrs = parseAttributes(selected[1] ?? "");
		const value =
			typeof optionAttrs.value === "string"
				? optionAttrs.value
				: decodeEntities(selected[2] ?? "").trim();
		fields.push({
			name,
			type: "select",
			required: attrs.required === true,
			default_value: value,
			value_present: value !== "",
			options: options.length,
		});
	}
	return fields;
}

/**
 * Extracts named submit buttons. A browser submits the clicked button; when
 * the model does not override one, the first named button is used.
 * @param {string} fragment
 * @returns {Array<{ name: string, type: string, required: boolean, default_value: string, value_present: boolean }>}
 */
function buttonFields(fragment) {
	/** @type {Array<{ name: string, type: string, required: boolean, default_value: string, value_present: boolean }>} */
	const fields = [];
	for (const match of fragment.matchAll(/<button\b([^>]*)>/gi)) {
		const attrs = parseAttributes(match[1] ?? "");
		const name = typeof attrs.name === "string" ? attrs.name : "";
		const type = (
			typeof attrs.type === "string" ? attrs.type : "submit"
		).toLowerCase();
		if (name === "" || type !== "submit" || attrs.disabled === true) continue;
		const value = typeof attrs.value === "string" ? attrs.value : "";
		fields.push({
			name,
			type,
			required: false,
			default_value: value,
			value_present: value !== "",
		});
	}
	return fields;
}

/**
 * Parses forms from one HTML document. Callers that will rebuild the request
 * may include default values; tool output omits them so captured values are
 * not copied into model context.
 * @param {string} html
 * @param {string} baseUrl
 * @param {{ includeValues?: boolean }} [opts]
 * @returns {FormInfo[]}
 */
export function extractForms(html, baseUrl, opts = {}) {
	const clean = stripNonControls(html);
	/** @type {FormInfo[]} */
	const forms = [];
	for (const match of clean.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form>/gi)) {
		if (forms.length >= MAX_FORMS) break;
		const attrs = parseAttributes(match[1] ?? "");
		const action = typeof attrs.action === "string" ? attrs.action : "";
		const enctype = (
			typeof attrs.enctype === "string" ? attrs.enctype : ""
		).toLowerCase();
		const fragment = match[2] ?? "";
		/** @type {FormField[]} */
		const rawFields = [
			...inputFields(fragment),
			...textareaFields(fragment),
			...selectFields(fragment),
			...buttonFields(fragment),
		].slice(0, MAX_FIELDS);
		forms.push({
			index: forms.length,
			method: (typeof attrs.method === "string"
				? attrs.method
				: "get"
			).toUpperCase(),
			action,
			resolved_action: resolveAction(action, baseUrl),
			enctype: enctype === "" ? "application/x-www-form-urlencoded" : enctype,
			fields:
				opts.includeValues === true
					? rawFields
					: rawFields.map(({ default_value: _omit, ...field }) => field),
		});
	}
	return forms;
}

/**
 * Select one form by action/index, or the only unambiguous form.
 * @param {FormInfo[]} forms
 * @param {{ action?: string, form_index?: number }} selector
 * @returns {FormInfo | null}
 */
export function selectForm(forms, selector) {
	const action = selector.action;
	if (action !== undefined) {
		return (
			forms.find((form) => {
				if (form.action === action || form.resolved_action === action) {
					return true;
				}
				try {
					return (
						new URL(action, form.resolved_action).pathname ===
						new URL(form.resolved_action).pathname
					);
				} catch {
					return false;
				}
			}) ?? null
		);
	}
	if (selector.form_index !== undefined) {
		return forms[selector.form_index] ?? null;
	}
	return forms.length === 1 ? (forms[0] ?? null) : null;
}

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
	const contentType = (flow.res_content_type ?? "").toLowerCase();
	const html =
		contentType.includes("html") ||
		(resBody !== null && resBody.subarray(0, 1).toString("latin1") === "<")
			? (decodeText(resBody) ?? "")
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
