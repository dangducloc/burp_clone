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
import { syncContentLength } from "../http/serializer.js";
import { matchScope } from "../pipeline/scope.js";
import { listScopeRules } from "../store/repo.js";
import { previewOf, resolveSendRequest } from "../tools/probe/index.js";
import { redactHead, redactText } from "../tools/redact.js";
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
				"Use op 'set_point' to replace one insertion point (query/path/body/JSON value or header) " +
				"by its id from get_endpoint_context, op 'set_path' to replace the whole path " +
				"(percent-encoded, traversal refused, query preserved, scope re-checked), or op " +
				"'set_form' to rebuild a form submission from the captured page with named field " +
				"overrides. The engine encodes the value for its context, re-frames Content-Length " +
				"and drops credentials on a cross-origin form action. Pass the returned request_b64 " +
				"to send_request, or park it with save_poc_to_repeater.",
			inputSchema: {
				flow_id: z
					.number()
					.int()
					.positive()
					.describe("The recorded flow to mutate."),
				mutation: z
					.object({
						op: z.enum(["set_point", "set_form", "set_path"]),
						point_id: z
							.string()
							.max(64)
							.optional()
							.describe("set_point: the insertion point id to replace."),
						value: z
							.string()
							.max(8192)
							.optional()
							.describe(
								"set_point: the replacement value. set_path: the new path (no query) — percent-encoded, dot segments refused.",
							),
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
			} else if (op === "set_path") {
				if (mutation.value === undefined) {
					return errorResult("set_path needs value (the new path, no query)");
				}
			} else {
				return errorResult(
					"mutation.op must be set_point, set_form or set_path",
				);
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
			// Stage 1.2 (secret boundary): the returned bytes ARE egress. The
			// recorded request may carry credential headers (captured traffic)
			// and a set_form may carry password fields — mask the secret
			// shapes, re-sync Content-Length, and say so. Full-fidelity
			// authenticated mutation is the Stage 4 handle path; the operator
			// UI/REST keeps raw bytes trusted-local.
			const head = redactHead(resolved.raw.subarray(0, req.headEnd));
			const redactedBody = redactText(
				resolved.raw.subarray(req.headEnd).toString("latin1"),
			);
			const egressBytes = syncContentLength(
				Buffer.concat([head.head, Buffer.from(redactedBody.text, "latin1")]),
			);
			const credentialRedacted = head.redacted || redactedBody.kinds.length > 0;
			return jsonResult({
				request_b64: egressBytes.toString("base64"),
				...(credentialRedacted
					? {
							credential_headers_redacted: true,
							note: "secret shapes masked on egress (Stage 1.2) — an authenticated mutation completes through the operator UI or the Stage 4 handle path, not through these bytes",
						}
					: {}),
				method: req.method ?? "GET",
				host,
				target: redactText(path).text,
				scheme: resolved.scheme,
				port: resolved.port ?? null,
				// the scope of the RESULT, not of the baseline it came from
				in_scope: inScope,
				source_flow_id: resolved.sourceFlowId ?? flow_id,
				// the preview comes from the EGRESS bytes — a query token in
				// the target stays masked here too
				preview: previewOf(egressBytes, {
					scheme: resolved.scheme,
					port: resolved.port,
				}),
				sent: false,
			});
		},
	);
}
