// Zod schemas + model-facing descriptions for the read-only chatbot tools (M8).
//
// This module is deliberately engine-free (no imports beyond zod) so the
// agent package stays testable without the engine and the engine can import
// it without pulling the AI SDK in. Executors live on the engine side
// (engine/chat/tools.js); the schema is the shared contract between them.
//
// Hard caps live in the schemas themselves (S1 lesson: max_bytes with a hard
// cap is what kept every eval run inside the per-question output budget).
import { z } from "zod";

/**
 * A tool definition as the agent loop and the AI SDK both see it.
 * `parameters` is a plain zod object — the AI SDK accepts zod directly as
 * `inputSchema`, so no JSON-schema conversion step exists (the engine's
 * `zod-to-json-schema` dependency stays unused).
 * @typedef {Object} ToolDef
 * @property {string} name
 * @property {string} description - model-facing usage guidance
 * @property {import("zod").ZodType} parameters
 */

export const SEARCH_HISTORY_INPUT = z.object({
	query: z
		.string()
		.min(1)
		.max(256)
		.optional()
		.describe(
			"Full-text search terms (a path fragment, header value, or body text). Omit to list the most recent flows.",
		),
	host: z
		.string()
		.min(1)
		.max(253)
		.optional()
		.describe("Filter by exact host name, e.g. 'localhost'."),
	limit: z
		.number()
		.int()
		.min(1)
		.max(50)
		.optional()
		.describe("Max rows to return (default 20)."),
});

export const GET_RESPONSE_INPUT = z.object({
	flow_id: z
		.number()
		.int()
		.positive()
		.describe("Flow id from search_history results."),
	max_bytes: z
		.number()
		.int()
		.min(64)
		.max(16384)
		.optional()
		.describe("Response body bytes to return (default 4096, hard cap 16384)."),
});

export const GET_SITEMAP_INPUT = z.object({
	host: z
		.string()
		.min(1)
		.max(253)
		.optional()
		.describe("Filter by exact host name."),
	limit: z
		.number()
		.int()
		.min(1)
		.max(300)
		.optional()
		.describe("Max rows to return (default 100)."),
});

export const DIFF_RESPONSES_INPUT = z.object({
	flow_id_a: z.number().int().positive().describe("First flow id to compare."),
	flow_id_b: z.number().int().positive().describe("Second flow id to compare."),
	max_bytes: z
		.number()
		.int()
		.min(64)
		.max(8192)
		.optional()
		.describe("Body bytes returned per side (default 4096, hard cap 8192)."),
});

export const GET_ENDPOINT_CONTEXT_INPUT = z.object({
	flow_id: z
		.number()
		.int()
		.positive()
		.describe("Flow id from search_history results."),
});

export const GET_SCAN_PLAN_INPUT = z.object({
	flow_id: z
		.number()
		.int()
		.positive()
		.describe("Flow id whose request should be planned."),
	checks: z
		.array(
			z.enum(["xss-reflect", "sqli-error", "open-redirect", "path-traversal"]),
		)
		.max(4)
		.optional()
		.describe("Evidence-based checks to include; omit for all four."),
	points: z
		.array(z.string().min(1).max(128))
		.max(10)
		.optional()
		.describe("Insertion-point ids from get_endpoint_context; omit for all."),
});

export const LIST_SCAN_JOBS_INPUT = z.object({
	host: z.string().min(1).max(253).optional().describe("Exact host filter."),
	limit: z
		.number()
		.int()
		.min(1)
		.max(20)
		.optional()
		.describe("Max scan jobs to return (default 10)."),
	offset: z.number().int().min(0).optional().describe("Pagination offset."),
});

export const GET_SCAN_FINDINGS_INPUT = z.object({
	scan_id: z.number().int().positive().describe("Scan job id."),
	severity: z.enum(["low", "medium", "high"]).optional(),
	limit: z
		.number()
		.int()
		.min(1)
		.max(50)
		.optional()
		.describe("Max findings to return (default 20)."),
	offset: z.number().int().min(0).optional().describe("Pagination offset."),
});

/** @type {ToolDef[]} */
export const READ_TOOLS = [
	{
		name: "search_history",
		description:
			"Search the recorded HTTP traffic (request/response history). " +
			"Full-text search over hosts, URLs, headers and body text when `query` is given; " +
			"list the most recent flows when it is not. Returns summaries only — use " +
			"get_response with a flow id to read an actual response.",
		parameters: SEARCH_HISTORY_INPUT,
	},
	{
		name: "get_response",
		description:
			"Read one recorded HTTP exchange: request line + redacted heads + " +
			"request body, and the response body — each side truncated to max_bytes. " +
			"Use after search_history to inspect a specific flow id.",
		parameters: GET_RESPONSE_INPUT,
	},
	{
		name: "get_endpoint_context",
		description:
			"Read compact probe context for one flow: the request's stable insertion-point ids " +
			"and forms parsed from its HTML response (method, action, field names/types). " +
			"Prefer this over get_response when choosing what to mutate; it omits captured values.",
		parameters: GET_ENDPOINT_CONTEXT_INPUT,
	},
	{
		name: "get_scan_plan",
		description:
			"Plan evidence-based scanner probes for one recorded request without sending: " +
			"returns target, selected points, checks, payloads, request count and plan hash. " +
			"Use it to choose bounded probes instead of inventing payloads.",
		parameters: GET_SCAN_PLAN_INPUT,
	},
	{
		name: "list_scan_jobs",
		description:
			"List scanner jobs and their progress/finding counts. Use after a scan runs " +
			"to locate a scan_id; summaries never include raw request bytes.",
		parameters: LIST_SCAN_JOBS_INPUT,
	},
	{
		name: "get_scan_findings",
		description:
			"Read evidence-backed findings for one scanner job. Findings include the exact " +
			"point, payload and bounded evidence; do not infer beyond what they show.",
		parameters: GET_SCAN_FINDINGS_INPUT,
	},
	{
		name: "get_sitemap",
		description:
			"List the site map of recorded traffic: one row per distinct " +
			"scheme/host/port/method/target with request counts and seen statuses. " +
			"Use for 'which endpoints exist' questions before narrowing with search_history.",
		parameters: GET_SITEMAP_INPUT,
	},
	{
		name: "diff_responses",
		description:
			"Fetch two recorded exchanges side by side (redacted heads + truncated " +
			"bodies) so their responses can be compared. Use for 'how do these two " +
			"responses differ' questions.",
		parameters: DIFF_RESPONSES_INPUT,
	},
];

/**
 * @param {string} name
 * @returns {ToolDef | undefined}
 */
export function findToolDef(name) {
	return READ_TOOLS.find((t) => t.name === name);
}

// ---- write tools (M11, Gate C) -------------------------------------
// send_request is the one write tool the chatbot gets. It is only
// offered to sessions in write mode, and every execution passes the
// guard gate + a user confirmation (engine/chat/confirmations.js) —
// the schema describes WHAT can be sent, the engine decides WHETHER.

export const RAW_REQUEST_INPUT = z.object({
	mode: z.literal("raw").optional(),
	request_b64: z
		.string()
		.max(4 * 1024 * 1024)
		.describe("full request wire bytes (head + body), base64-encoded"),
	scheme: z.enum(["http", "https"]).default("http"),
	port: z.number().int().min(1).max(65535).optional(),
	timeout_ms: z.number().int().min(100).max(120000).default(10000),
});

export const REQUEST_MUTATION_INPUT = z.discriminatedUnion("op", [
	z.object({
		op: z.literal("set_point"),
		point_id: z
			.string()
			.min(1)
			.max(128)
			.describe("insertion-point id from get_endpoint_context, e.g. body.uid"),
		value: z
			.string()
			.max(65536)
			.describe("replacement value; the engine applies location encoding"),
	}),
	z.object({
		op: z.literal("set_form"),
		action: z
			.string()
			.max(2048)
			.optional()
			.describe("form action from get_endpoint_context"),
		form_index: z.number().int().min(0).max(9).optional(),
		values: z
			.record(z.string().min(1).max(128), z.string().max(65536))
			.optional()
			.describe("overrides for named form fields; other defaults are kept"),
	}),
	z.object({
		op: z.literal("set_plan_step"),
		plan_hash: z.string().length(64).describe("hash returned by get_scan_plan"),
		seq: z.coerce
			.number()
			.int()
			.min(0)
			.max(10000)
			.describe("step sequence from get_scan_plan"),
	}),
]);

export const FLOW_BASELINE_INPUT = z.object({
	mode: z.literal("flow_baseline"),
	flow_id: z.coerce
		.number()
		.int()
		.positive()
		.describe("recorded baseline flow; the engine keeps its method/context"),
	mutation: REQUEST_MUTATION_INPUT,
	timeout_ms: z.number().int().min(100).max(120000).default(10000),
});

export const SEND_REQUEST_INPUT = z.union([
	RAW_REQUEST_INPUT,
	FLOW_BASELINE_INPUT,
]);

/** @type {ToolDef[]} */
export const WRITE_TOOLS = [
	{
		name: "send_request",
		description:
			"Send one HTTP request. Write tool: requires write mode and user approval of " +
			"the exact materialized bytes via a confirmation card — the turn pauses until " +
			"they decide. Out-of-scope targets are refused by the engine. " +
			"Prefer mode='flow_baseline': set_form rebuilds a captured HTML form, set_point replaces " +
			"one recorded insertion point, and set_plan_step sends one exact evidence-based scanner step. " +
			"Use mode='raw' only when no recorded baseline exists.",
		parameters: SEND_REQUEST_INPUT,
	},
];

/**
 * @param {string} name
 * @returns {ToolDef | undefined}
 */
export function findWriteToolDef(name) {
	return WRITE_TOOLS.find((t) => t.name === name);
}
