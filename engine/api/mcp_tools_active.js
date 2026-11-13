// MCP tools that touch traffic or write state (M12) — extracted from
// mcp_server.js so no file crosses the 400-line rule. Sending goes through the
// shared sender, so the ADR-9 tier-2 scope block and the audit log apply.
import { z } from "zod";
import { decodeContent, unchunk } from "../http/decode.js";
import { findHeader } from "../http/model.js";
import { parseResponse } from "../http/parser.js";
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
	savePassiveFindings,
} from "../store/repo.js";
import { runPassiveChecks } from "../tools/passive/index.js";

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
 * Registers the traffic-touching / state-writing tools on an MCP server.
 * @param {import("@modelcontextprotocol/sdk/server/mcp.js").McpServer} server
 * @param {{ db: import("better-sqlite3").Database, blobStore: import("../store/blobs.js").BlobStore | null }} ctx
 */
export function registerActiveTools(server, { db, blobStore }) {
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
}
