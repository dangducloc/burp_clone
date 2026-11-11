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
