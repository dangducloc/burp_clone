// MCP tool that materializes a mutated request from a recorded flow.
//
// This is ADR-22's structured probing without the deleted Chat pipeline: the
// model names a recorded flow and ONE mutation, and the engine turns that
// into the exact wire bytes. The model never has to hand-encode base64 or
// guess a form's method, action or field names.
//
// The tool sends nothing — it hands the bytes back. The caller decides:
//   - `send_request` with the returned bytes, or
//   - `save_poc_to_repeater` to park them for the operator.
//
// Every send still goes through the shared sender, so the ADR-9 scope block
// and the audit log apply exactly as they do for a raw request.
import { z } from "zod";
import { parseRequest, resolveTarget } from "../http/parser.js";
import { matchScope } from "../pipeline/scope.js";
import { listScopeRules } from "../store/repo.js";
import { previewOf, resolveSendRequest } from "../tools/probe/index.js";
import { errorResult, jsonResult } from "./mcp_result.js";

/**
 * @param {import("@modelcontextprotocol/sdk/server/mcp.js").McpServer} server
 * @param {{ db: import("better-sqlite3").Database, blobStore: import("../store/blobs.js").BlobStore | null }} ctx
 */
export function registerMutateTools(server, { db, blobStore }) {
	server.registerTool(
		"mutate_flow",
		{
			title: "Mutate a recorded flow",
			description:
				"Build the exact request bytes of a mutated copy of a recorded flow — sends nothing. " +
				"Use op 'set_point' to replace one insertion point (query/body/JSON value or header) " +
				"by its id from get_endpoint_context, or op 'set_form' to rebuild a form submission " +
				"from the captured page with named field overrides. The engine encodes the value " +
				"for its context, re-frames Content-Length and drops credentials on a cross-origin " +
				"form action. Pass the returned request_b64 to send_request, or park it with " +
				"save_poc_to_repeater.",
			inputSchema: {
				flow_id: z
					.number()
					.int()
					.positive()
					.describe("The recorded flow to mutate."),
				mutation: z
					.object({
						op: z.enum(["set_point", "set_form"]),
						point_id: z
							.string()
							.max(64)
							.optional()
							.describe("set_point: the insertion point id to replace."),
						value: z
							.string()
							.max(8192)
							.optional()
							.describe("set_point: the replacement value."),
						action: z
							.string()
							.max(2048)
							.optional()
							.describe("set_form: the form action (path or URL)."),
						form_index: z
							.number()
							.int()
							.min(0)
							.optional()
							.describe(
								"set_form: the form index when the action is ambiguous.",
							),
						values: z
							.record(z.string(), z.string().max(8192))
							.optional()
							.describe("set_form: field name -> value overrides."),
					})
					.describe("The one mutation to apply."),
			},
		},
		async ({ flow_id, mutation }) => {
			const op = mutation?.op;
			if (op === "set_point") {
				if (mutation.point_id === undefined || mutation.value === undefined) {
					return errorResult(
						"set_point needs both point_id and value (see get_endpoint_context)",
					);
				}
			} else if (op === "set_form") {
				if (
					mutation.action === undefined &&
					mutation.form_index === undefined
				) {
					return errorResult(
						"set_form needs action or form_index (see get_endpoint_context)",
					);
				}
			} else {
				return errorResult("mutation.op must be set_point or set_form");
			}

			const resolved = resolveSendRequest(
				{ db, blobStore },
				{
					mode: "flow_baseline",
					flow_id,
					mutation,
				},
			);
			if ("code" in resolved) {
				return errorResult(`${resolved.code}: ${resolved.message}`);
			}

			const req = parseRequest(resolved.raw);
			const target = resolveTarget(req);
			const host = target?.host ?? "";
			const path = target?.path ?? "";
			const inScope =
				target === null
					? false
					: matchScope(listScopeRules(db), target.host, path);
			return jsonResult({
				request_b64: resolved.raw.toString("base64"),
				method: req.method ?? "GET",
				host,
				target: path,
				scheme: resolved.scheme,
				port: resolved.port ?? null,
				// the scope of the RESULT, not of the baseline it came from
				in_scope: inScope,
				source_flow_id: resolved.sourceFlowId ?? flow_id,
				preview: previewOf(resolved.raw, {
					scheme: resolved.scheme,
					port: resolved.port,
				}),
				sent: false,
			});
		},
	);
}
