// MCP tools that park a proof-of-concept for the operator's Repeater
// (ADR-24). Separate from ./mcp_tools_active.js so no file crosses the
// 400-line rule.
//
// The MCP server runs in its own process, so it cannot push a tab into the
// UI directly. The hand-off goes through the project database: the request
// bytes are parked in `repeater_poc` and the UI picks them up when it looks
// for pending POCs. Parking sends nothing — the operator presses Send.
import { z } from "zod";
import {
	InvalidRequestError,
	OutOfScopeError,
} from "../pipeline/send_errors.js";
import { addAuditEntry, getFlow, getFlowBody } from "../store/repo.js";
import { parkRepeaterPoc } from "../tools/repeater.js";

/**
 * @param {import("@modelcontextprotocol/sdk/server/mcp.js").McpServer} server
 * @param {{ db: import("better-sqlite3").Database, blobStore: import("../store/blobs.js").BlobStore | null }} ctx
 */
export function registerPocTools(server, { db, blobStore }) {
	server.registerTool(
		"save_poc_to_repeater",
		{
			title: "Save a POC to Repeater",
			description:
				"Park a proof-of-concept request for the operator's Repeater without sending it. " +
				"Give either `flow_id` (the stored request bytes of a recorded flow) or " +
				"`request_b64` (the exact request bytes). The target must be in scope. " +
				"The POC shows up as a new Repeater tab; the operator decides whether to send it.",
			inputSchema: {
				name: z
					.string()
					.min(1)
					.max(120)
					.optional()
					.describe("Label of the Repeater tab, e.g. 'SQLi ?id=1'."),
				flow_id: z
					.number()
					.int()
					.positive()
					.optional()
					.describe("Use the stored request of this recorded flow as the POC."),
				request_b64: z
					.string()
					.max(4 * 1024 * 1024)
					.optional()
					.describe(
						"The exact request bytes (head + body), base64-encoded — instead of flow_id.",
					),
				scheme: z.enum(["http", "https"]).optional(),
				port: z.number().int().min(1).max(65535).optional(),
				notes: z
					.string()
					.max(4096)
					.optional()
					.describe(
						"What the POC demonstrates (kept with the parked request).",
					),
			},
		},
		async ({ name, flow_id, request_b64, scheme, port, notes }) => {
			const hasFlow = flow_id !== undefined;
			const hasRaw = request_b64 !== undefined && request_b64 !== "";
			if (hasFlow === hasRaw) {
				return {
					content: [
						{
							type: "text",
							text: "give exactly one of flow_id or request_b64",
						},
					],
					isError: true,
				};
			}

			/** @type {Buffer} */
			let raw;
			/** @type {"http" | "https" | undefined} */
			let flowScheme;
			/** @type {number | undefined} */
			let flowPort;
			if (hasFlow) {
				const flow = getFlow(db, flow_id);
				if (flow === undefined) {
					return {
						content: [{ type: "text", text: `flow ${flow_id} not found` }],
						isError: true,
					};
				}
				const body =
					getFlowBody(db, blobStore, flow_id, "req") ?? Buffer.alloc(0);
				raw = Buffer.concat([flow.req_head, body]);
				flowScheme = flow.scheme === "https" ? "https" : "http";
				flowPort = flow.port === 0 ? undefined : flow.port;
			} else {
				raw = Buffer.from(request_b64 ?? "", "base64");
			}

			try {
				const poc = parkRepeaterPoc({
					db,
					blobStore,
					poc: {
						raw,
						name,
						scheme: scheme ?? flowScheme,
						port: port ?? flowPort,
						flowId: hasFlow ? flow_id : null,
						notes,
					},
				});
				// every write action leaves an audit trail (PLAN.md §5)
				addAuditEntry(db, {
					actor: "agent",
					action: "mcp-save-poc",
					params: JSON.stringify({
						poc_id: poc.id,
						host: poc.host,
						target: poc.target,
						method: poc.method,
						bytes: raw.length,
					}),
					resultSummary: `parked POC #${poc.id} for the Repeater (nothing sent)`,
				});
				return {
					content: [
						{
							type: "text",
							text: JSON.stringify(
								{
									poc_id: poc.id,
									name: poc.name,
									scheme: poc.scheme,
									host: poc.host,
									target: poc.target,
									method: poc.method,
									queued_for: "repeater",
									sent: false,
								},
								null,
								2,
							),
						},
					],
				};
			} catch (err) {
				const message =
					err instanceof OutOfScopeError
						? `out-of-scope: ${err.target.host}:${err.target.port}${err.target.path}`
						: err instanceof InvalidRequestError
							? `invalid request: ${err.message}`
							: `save failed: ${err instanceof Error ? err.message : String(err)}`;
				return { content: [{ type: "text", text: message }], isError: true };
			}
		},
	);
}
