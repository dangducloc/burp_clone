import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { decodeContent, unchunk } from "../http/decode.js";
import { findHeader } from "../http/model.js";
import { parseRequest, parseResponse } from "../http/parser.js";
import {
	InvalidRequestError,
	OutOfScopeError,
	sendRaw,
} from "../pipeline/sender.js";
import { decodeText } from "../store/blobs.js";
import {
	addAuditEntry,
	getFlow,
	getFlowBody,
	listFlows,
	listPassiveFindings,
	listScopeRules,
	listSitemapRows,
	savePassiveFindings,
	searchFlows,
} from "../store/repo.js";
import { compareMessages } from "../tools/comparer.js";
import {
	DECODER_DIRECTIONS,
	DECODER_OPS,
	transform,
} from "../tools/decoder.js";
import { exportRequest } from "../tools/export/index.js";
import { runPassiveChecks } from "../tools/passive/index.js";

/**
 * MCP server (M12): the same tool set an external MCP client gets —
 * works without the chatbot, exactly like PLAN.md asks. Tool schemas are
 * zod definitions in the same style as the REST API (ADR-4); anything that
 * sends traffic goes through the shared sender, so the ADR-9 tier-2 scope
 * hard block and the audit log apply identically.
 *
 * Transport: stdio (MCP standard). Run with `bc mcp` and point the client's
 * config at `node engine/bin/bc.js mcp --db data/proxy.sqlite`.
 *
 * @typedef {Object} McpOptions
 * @property {import("better-sqlite3").Database} db
 * @property {import("../store/blobs.js").BlobStore | null} [blobStore]
 */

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

const SEND_SHAPE = {
	request_b64: z
		.string()
		.max(4 * 1024 * 1024)
		.describe("full request wire bytes (head + body), base64-encoded"),
	scheme: z.enum(["http", "https"]).default("http"),
	port: z.number().int().min(1).max(65535).optional(),
	timeout_ms: z.number().int().min(100).max(30000).default(10000),
};

/**
 * @param {McpOptions} opts
 * @returns {McpServer}
 */
export function createMcpServer(opts) {
	const db = opts.db;
	const blobStore = opts.blobStore ?? null;
	const server = new McpServer({ name: "burpclone", version: "0.1.0" });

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
			}).map(({ req_head, req_body, res_head, res_body, ...meta }) => meta);
			return {
				content: [{ type: "text", text: JSON.stringify(flows, null, 2) }],
			};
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
			const hits = searchFlows(db, q, { limit });
			return {
				content: [{ type: "text", text: JSON.stringify(hits, null, 2) }],
			};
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

	server.registerTool(
		"get_flow_body",
		{
			title: "Get flow body",
			description:
				"Get the decoded text of a request or response body (truncated to 64 KiB).",
			inputSchema: {
				id: z.number().int().positive(),
				side: z.enum(["req", "res"]),
			},
		},
		async ({ id, side }) => {
			const body = getFlowBody(db, blobStore, id, side);
			if (body === null) {
				return {
					content: [{ type: "text", text: "no body (or flow missing)" }],
					isError: true,
				};
			}
			// bodies may be chunked/compressed on the wire — decode like the
			// passive scan does before handing text to the model
			let raw = body;
			const flow = getFlow(db, id);
			if (flow !== undefined) {
				if (side === "res" && flow.res_head !== null) {
					const res = parseResponse(flow.res_head);
					if (res.bodyKind === "chunked") raw = unchunk(raw).body;
					const encoding = findHeader(res.headers, "content-encoding") ?? "";
					const decoded = decodeContent(raw, encoding, {
						maxOutputLength: 1024 * 1024,
					});
					if (decoded.body !== null) raw = decoded.body;
				} else if (side === "req") {
					// a chunked request body reaches the model de-framed too
					const req = parseRequest(flow.req_head);
					if (req.bodyKind === "chunked") raw = unchunk(raw).body;
				}
			}
			const text = decodeText(raw) ?? "";
			return {
				content: [
					{
						type: "text",
						text:
							text.length > 65536
								? `${text.slice(0, 65536)}\n…[truncated]`
								: text,
					},
				],
			};
		},
	);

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
		"send_request",
		{
			title: "Send raw request",
			description:
				"Send a raw HTTP request exactly as written (Repeater). Scope-enforced: out-of-scope hosts are rejected by the engine, and the flow is recorded like any other.",
			inputSchema: SEND_SHAPE,
		},
		async ({ request_b64, scheme, port, timeout_ms }) => {
			const raw = Buffer.from(request_b64, "base64");
			try {
				const { flowId, status } = await sendRaw({
					db,
					blobStore,
					raw,
					// MCP traffic is agent-driven — it must be visible as such in
					// the history, not as a repeater click
					source: "agent",
					scheme,
					...(port !== undefined ? { port } : {}),
					timeoutMs: timeout_ms,
				});
				// every write action leaves an audit trail (PLAN.md §5)
				addAuditEntry(db, {
					actor: "agent",
					action: "mcp-send",
					params: JSON.stringify({
						flow_id: flowId,
						bytes: raw.length,
						scheme,
						...(port !== undefined ? { port } : {}),
					}),
					resultSummary: `sent via MCP, status ${status ?? "none"}`,
					flowId,
				});
				return {
					content: [
						{
							type: "text",
							text: JSON.stringify({ flow_id: flowId, status }, null, 2),
						},
					],
				};
			} catch (err) {
				const message =
					err instanceof OutOfScopeError
						? `out-of-scope: ${err.target.host}:${err.target.port}${err.target.path}`
						: err instanceof InvalidRequestError
							? `invalid request: ${err.message}`
							: `send failed: ${err instanceof Error ? err.message : String(err)}`;
				return { content: [{ type: "text", text: message }], isError: true };
			}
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
				format: z.enum(["curl", "python"]),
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
		"run_passive_scan",
		{
			title: "Run passive scan",
			description:
				"Run read-only passive checks (missing security headers, cookie flags, version disclosure) over stored flows and store the findings. Sends nothing.",
			inputSchema: {
				ids: z.array(z.number().int().positive()).max(1000).optional(),
				limit: z.number().int().min(1).max(1000).default(200),
			},
		},
		async ({ ids, limit }) => {
			/** @type {import("../store/repo.js").FlowRow[]} */
			const flows =
				ids === undefined
					? listFlows(db, { limit }).filter((f) => f.res_head !== null)
					: /** @type {import("../store/repo.js").FlowRow[]} */ (
							ids
								.map((id) => getFlow(db, id))
								.filter((f) => f !== undefined && f.res_head !== null)
						);
			/** @type {Record<string, unknown>[]} */
			const results = [];
			for (const flow of flows) {
				if (flow.res_head === null) continue;
				const res = parseResponse(flow.res_head);
				const body = getFlowBody(db, blobStore, flow.id, "res");
				let bodyText = "";
				if (body !== null && body.length > 0) {
					let raw = body;
					if (res.bodyKind === "chunked") raw = unchunk(raw).body;
					const encoding = findHeader(res.headers, "content-encoding") ?? "";
					const decoded = decodeContent(raw, encoding, {
						maxOutputLength: 4 * 1024 * 1024,
					});
					const text = decoded.body !== null ? decodeText(decoded.body) : null;
					if (text !== null) bodyText = text;
				}
				const findings = runPassiveChecks(res, bodyText);
				savePassiveFindings(db, flow.id, findings);
				results.push({ flow_id: flow.id, findings });
			}
			return {
				content: [
					{
						type: "text",
						text: JSON.stringify({ scanned: results.length, results }, null, 2),
					},
				],
			};
		},
	);

	server.registerTool(
		"list_passive_findings",
		{
			title: "List passive findings",
			description: "List stored passive-check findings, worst severity first.",
			inputSchema: {
				limit: z.number().int().min(1).max(10000).default(200),
				offset: z.number().int().min(0).default(0),
				check_id: z.string().max(64).optional(),
				severity: z.enum(["low", "medium", "high"]).optional(),
			},
		},
		async ({ limit, offset, check_id, severity }) => {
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

	return server;
}

/**
 * Sitemap with an optional host filter.
 * @param {import("better-sqlite3").Database} db
 * @param {string | undefined} host
 */
function buildSitemapSafe(db, host) {
	return listSitemapRows(db, host !== undefined ? { host } : {});
}

/**
 * Connects the MCP server over stdio and waits for the transport to close.
 * @param {McpOptions} opts
 */
export async function runMcpServer(opts) {
	const server = createMcpServer(opts);
	const transport = new StdioServerTransport();
	await server.connect(transport);
	// stdio stays open for the lifetime of the client session; when the client
	// goes away the transport closes and the process exits cleanly (no
	// "unsettled top-level await" exit code 13)
	await new Promise((resolve) => {
		transport.onclose = () => resolve(undefined);
	});
}
