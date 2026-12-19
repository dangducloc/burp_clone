// MCP read tools (M12) — extracted from mcp_server.js so no file crosses the
// 400-line rule. Read-only over stored traffic: nothing here sends a request.
import { z } from "zod";
import {
	getFlow,
	getFlowBody,
	listFlows,
	listPassiveFindingGroups,
	listPassiveFindings,
	listPassiveGroupOccurrences,
	listScopeRules,
	listSitemapRows,
	searchFlows,
} from "../store/repo.js";
import { compareMessages } from "../tools/comparer.js";
import {
	DECODER_DIRECTIONS,
	DECODER_OPS,
	transform,
} from "../tools/decoder.js";
import { EXPORT_FORMATS, exportRequest } from "../tools/export/index.js";
import { runGetEndpointContext } from "../tools/probe/index.js";
import { flowSummary, jsonListResult } from "./mcp_result.js";
import { registerBodyTool } from "./mcp_tool_body.js";

const FLOW_LIST_SHAPE = {
	limit: z.number().int().min(1).max(1000).default(100),
	offset: z.number().int().min(0).default(0),
	source: z
		.enum([
			"proxy",
			"repeater",
			"intruder",
			"macro",
			"agent",
			"browser",
			"import",
		])
		.optional(),
	host: z.string().max(253).optional(),
	in_scope: z.boolean().optional(),
};

/**
 * Sitemap with an optional host filter.
 * @param {import("better-sqlite3").Database} db
 * @param {string | undefined} host
 */
function buildSitemapSafe(db, host) {
	return listSitemapRows(db, host !== undefined ? { host } : {});
}

/**
 * Registers the read-only tools on an MCP server.
 * @param {import("@modelcontextprotocol/sdk/server/mcp.js").McpServer} server
 * @param {{ db: import("better-sqlite3").Database, blobStore: import("../store/blobs.js").BlobStore | null }} ctx
 */
export function registerReadTools(server, { db, blobStore }) {
	server.registerTool(
		"list_flows",
		{
			title: "List flows",
			description:
				"List recorded HTTP flows (newest first) with metadata only — no wire bytes.",
			inputSchema: FLOW_LIST_SHAPE,
		},
		async ({ limit, offset, source, host, in_scope }) => {
			const flows = listFlows(db, {
				limit,
				offset,
				...(source !== undefined ? { source } : {}),
				...(host !== undefined ? { host } : {}),
				...(in_scope !== undefined ? { inScope: in_scope } : {}),
			}).map(flowSummary);
			return jsonListResult(flows);
		},
	);

	server.registerTool(
		"search_flows",
		{
			title: "Search flows",
			description:
				"Full-text search (FTS5) over recorded request/response headers and bodies.",
			inputSchema: {
				q: z.string().min(1).max(256),
				limit: z.number().int().min(1).max(1000).default(50),
			},
		},
		async ({ q, limit }) => {
			const hits = searchFlows(db, q, { limit }).map(flowSummary);
			return jsonListResult(hits);
		},
	);

	server.registerTool(
		"get_flow",
		{
			title: "Get flow",
			description:
				"Get one flow: metadata plus both raw heads (base64). Use get_flow_body for bodies.",
			inputSchema: { id: z.number().int().positive() },
		},
		async ({ id }) => {
			const flow = getFlow(db, id);
			if (flow === undefined) {
				return {
					content: [{ type: "text", text: "not found" }],
					isError: true,
				};
			}
			const out = {
				...flow,
				req_head: undefined,
				req_body: undefined,
				res_head: undefined,
				res_body: undefined,
				req_head_b64: flow.req_head.toString("base64"),
				res_head_b64:
					flow.res_head === null ? null : flow.res_head.toString("base64"),
			};
			return {
				content: [{ type: "text", text: JSON.stringify(out, null, 2) }],
			};
		},
	);

	registerBodyTool(server, { db, blobStore });

	server.registerTool(
		"list_scope_rules",
		{
			title: "List scope rules",
			description:
				"List the include/exclude scope rules (ADR-9 two-tier scope).",
			inputSchema: {},
		},
		async () => {
			const rules = listScopeRules(db);
			return {
				content: [{ type: "text", text: JSON.stringify(rules, null, 2) }],
			};
		},
	);

	server.registerTool(
		"decode",
		{
			title: "Decode / encode",
			description:
				"Transform text with base64, URL, hex, HTML-entity, JWT-decode or gzip ops.",
			inputSchema: {
				op: z.enum(DECODER_OPS),
				direction: z.enum(DECODER_DIRECTIONS),
				input: z.string().max(1024 * 1024),
			},
		},
		async ({ op, direction, input }) => {
			try {
				const { output, json } = transform(
					op,
					direction,
					Buffer.from(input, "utf8"),
				);
				const text = output.toString("utf8");
				return {
					content: [
						{
							type: "text",
							text:
								json === null || json === undefined
									? text
									: JSON.stringify({ output: text, json }, null, 2),
						},
					],
				};
			} catch (err) {
				return {
					content: [
						{
							type: "text",
							text: `error: ${err instanceof Error ? err.message : String(err)}`,
						},
					],
					isError: true,
				};
			}
		},
	);

	server.registerTool(
		"export_request",
		{
			title: "Export request",
			description:
				"Export a stored request as a curl command or Python requests snippet.",
			inputSchema: {
				flow_id: z.number().int().positive(),
				format: z.enum(EXPORT_FORMATS),
				scheme: z.enum(["http", "https"]).optional(),
			},
		},
		async ({ flow_id, format, scheme }) => {
			const flow = getFlow(db, flow_id);
			if (flow === undefined) {
				return {
					content: [{ type: "text", text: "not found" }],
					isError: true,
				};
			}
			const body =
				getFlowBody(db, blobStore, flow_id, "req") ?? Buffer.alloc(0);
			const bytes = Buffer.concat([flow.req_head, body]);
			return {
				content: [
					{
						type: "text",
						text: exportRequest(
							bytes,
							format,
							// the flow knows its own scheme — the caller only
							// overrides
							scheme !== undefined
								? { scheme }
								: { scheme: flow.scheme === "https" ? "https" : "http" },
						),
					},
				],
			};
		},
	);

	server.registerTool(
		"list_passive_findings",
		{
			title: "List passive findings",
			description:
				"List stored passive-check findings, worst severity first. With grouped=true, returns one row per versioned root-cause signature (cross-flow dedupe) with per-flow occurrences.",
			inputSchema: {
				limit: z.number().int().min(1).max(10000).default(200),
				offset: z.number().int().min(0).default(0),
				check_id: z.string().max(64).optional(),
				severity: z.enum(["low", "medium", "high"]).optional(),
				grouped: z.boolean().optional(),
			},
		},
		async ({ limit, offset, check_id, severity, grouped }) => {
			if (grouped === true) {
				const groups = listPassiveFindingGroups(
					db,
					severity !== undefined ? { limit, severity } : { limit },
				);
				return {
					content: [
						{
							type: "text",
							text: JSON.stringify(
								groups.map((g) => ({
									...g,
									occurrences: listPassiveGroupOccurrences(db, {
										checkId: g.check_id,
										signatureVersion: g.signature_version,
										rootCauseKey: g.root_cause_key,
									}),
								})),
								null,
								2,
							),
						},
					],
				};
			}
			const findings = listPassiveFindings(db, {
				limit,
				offset,
				...(check_id !== undefined ? { checkId: check_id } : {}),
				...(severity !== undefined ? { severity } : {}),
			});
			return {
				content: [{ type: "text", text: JSON.stringify(findings, null, 2) }],
			};
		},
	);

	server.registerTool(
		"get_sitemap",
		{
			title: "Get sitemap",
			description:
				"Grouped request map: one row per (scheme, host, port, method, target).",
			inputSchema: { host: z.string().max(253).optional() },
		},
		async ({ host }) => {
			const rows = buildSitemapSafe(db, host);
			return {
				content: [{ type: "text", text: JSON.stringify(rows, null, 2) }],
			};
		},
	);

	server.registerTool(
		"compare",
		{
			title: "Compare messages",
			description:
				"Diff two stored messages (request or response) — same engine the Comparer uses.",
			inputSchema: {
				a_flow_id: z.number().int().positive(),
				a_side: z.enum(["req", "res"]),
				b_flow_id: z.number().int().positive(),
				b_side: z.enum(["req", "res"]),
			},
		},
		async ({ a_flow_id, a_side, b_flow_id, b_side }) => {
			/**
			 * @param {number} id
			 * @param {"req" | "res"} side
			 */
			const build = (id, side) => {
				const flow = getFlow(db, id);
				if (flow === undefined) return null;
				if (side === "req") {
					const body = getFlowBody(db, blobStore, id, "req") ?? Buffer.alloc(0);
					return Buffer.concat([flow.req_head, body]);
				}
				const head = flow.res_head ?? Buffer.alloc(0);
				const body = getFlowBody(db, blobStore, id, "res") ?? Buffer.alloc(0);
				return Buffer.concat([head, body]);
			};
			const a = build(a_flow_id, a_side);
			const b = build(b_flow_id, b_side);
			if (a === null || b === null) {
				return {
					content: [{ type: "text", text: "not found" }],
					isError: true,
				};
			}
			return {
				content: [
					{
						type: "text",
						text: JSON.stringify(compareMessages(a, b), null, 2),
					},
				],
			};
		},
	);

	server.registerTool(
		"get_endpoint_context",
		{
			title: "Get endpoint context",
			description:
				"Extract structured insertion points and forms from a recorded flow: " +
				"query parameters, form fields, JSON string values, and the Referer header. " +
				"Use to choose what to mutate before sending a probe.",
			inputSchema: {
				flow_id: z
					.number()
					.int()
					.positive()
					.describe("Flow id from list_flows or search_flows."),
			},
		},
		async ({ flow_id }) => {
			try {
				const flow = getFlow(db, flow_id);
				if (flow === undefined) {
					return {
						content: [{ type: "text", text: "not found" }],
						isError: true,
					};
				}
				const ctx = { db, blobStore };
				const json = runGetEndpointContext(ctx, { flow_id });
				return {
					content: [{ type: "text", text: json }],
				};
			} catch (err) {
				return {
					content: [
						{
							type: "text",
							text: `error: ${err instanceof Error ? err.message : String(err)}`,
						},
					],
					isError: true,
				};
			}
		},
	);
}
