// Phase 4.1 Stage 4.1.3 — the invoke_extension MCP tool.
//
// One guarded tool, not a new surface: the extension runs in the shared
// sandbox child (no db, no sockets of its own) and every bc.<tool>(args)
// call is answered by the real registered tools through the mirror, so the
// shared sender, scope block, freeze, flow recording, and audit apply
// unchanged. The manifest bounds what the facade may call and what budgets
// the child gets (engine/extension/runtime.js).
//
// Deliberately NOT on the mirror server (withExtensionInvoke: false): a
// child that could spawn children would break the one-run budget model.
import { createHash } from "node:crypto";
import { z } from "zod";
import { attachEvidenceLink } from "../cases/repo.js";
import { getCase } from "../cases/service.js";
import { getExtension, recordExtensionRun } from "../extension/index.js";
import { runExtension } from "../extension/runtime.js";
import { getFreeze } from "../pipeline/kill.js";
import { addAuditEntry } from "../store/repo.js";
import { redactText, redactValue } from "../tools/redact.js";
import { errorResult, jsonResult } from "./mcp_result.js";

/**
 * @param {unknown} value
 * @param {number} cap
 * @returns {unknown}
 */
function resultFieldFor(value, cap) {
	if (value === undefined || value === null) return null;
	/** @type {string} */
	let text;
	try {
		text = JSON.stringify(value) ?? "";
	} catch {
		return { unserializable: true, preview: String(value) };
	}
	if (Buffer.byteLength(text) <= cap) return value;
	return { truncated: true, bytes: text.length, preview: text.slice(0, cap) };
}

/**
 * @param {import("@modelcontextprotocol/sdk/server/mcp.js").McpServer} server
 * @param {{
 *   db: import("better-sqlite3").Database,
 *   gate?: (tool: string) => { content: Array<{ type: "text", text: string }>, isError: true } | null,
 *   callTool: (name: string, args: Record<string, unknown>) => Promise<{ text: string, isError: boolean }>,
 * }} ctx
 */
export function registerExtensionInvokeTool(server, { db, gate, callTool }) {
	const refuse = gate ?? (() => null);
	// one extension child at a time keeps the budgets unambiguous
	let busy = false;

	server.registerTool(
		"invoke_extension",
		{
			title: "Invoke an installed extension",
			description:
				"Run an operator-installed, enabled extension inside the engine sandbox. " +
				"The extension's manifest decides which bc.<tool>(args) calls it may make " +
				"and its budgets (wall clock, tool calls, sends, output); the shared sender " +
				"applies scope, the freeze, recording and audit to every call it causes. " +
				"Read list_extensions / get_extension_manifest first. Registry mutation is " +
				"operator-only: this tool cannot install, enable, disable or remove.",
			inputSchema: {
				// optional in the schema so the standalone gate answers a typed
				// capability error before input validation refuses the call
				extension_id: z.string().min(1).max(64).optional(),
				arguments: z
					.record(z.string(), z.unknown())
					.optional()
					.describe(
						"Startup arguments the extension reads as the bcArgs global.",
					),
				case_id: z.number().int().positive().optional(),
				wall_clock_ms: z
					.number()
					.int()
					.min(1000)
					.max(120_000)
					.optional()
					.describe(
						"Wall-clock override — can only LOWER the manifest budget (max 120000).",
					),
			},
		},
		/** @param {{ extension_id?: string, arguments?: Record<string, unknown>, case_id?: number, wall_clock_ms?: number }} args */
		async ({
			extension_id,
			arguments: extensionArgs,
			case_id,
			wall_clock_ms,
		}) => {
			const refused = refuse("invoke_extension");
			if (refused !== null) return refused;
			if (extension_id === undefined) {
				return errorResult("invalid-request: extension_id is required");
			}
			if (busy) {
				return errorResult(
					"an extension run is in progress — wait for it to finish",
				);
			}
			const row = getExtension(db, extension_id);
			if (row === undefined) {
				return errorResult(
					`unknown-extension: no extension id "${extension_id}"`,
				);
			}
			if (row.enabled !== 1) {
				return errorResult(
					`extension-disabled: "${extension_id}" is not enabled — the operator enables it with bc extension enable`,
				);
			}
			const freeze = getFreeze(db);
			if (freeze !== undefined && freeze !== null) {
				return errorResult(
					`extension-frozen: the engine freeze (${freeze.level}) refuses every extension invocation — the operator lifts it with bc control thaw`,
				);
			}
			if (case_id !== undefined && getCase(db, case_id) === undefined) {
				return errorResult(`unknown-case: no case id ${case_id}`);
			}
			busy = true;
			try {
				const entrySha256 = createHash("sha256")
					.update(row.bundle_hash)
					.digest("hex");
				/** @type {Awaited<ReturnType<typeof runExtension>>} */
				let out;
				try {
					out = await runExtension({
						row,
						extensionArgs: extensionArgs ?? {},
						...(wall_clock_ms === undefined
							? {}
							: { wallClockMs: wall_clock_ms }),
						callTool,
					});
				} catch (err) {
					const message = err instanceof Error ? err.message : String(err);
					// typed pre-child refusals (manifest/class/entry) name themselves
					return errorResult(
						message.startsWith("extension-") ||
							message.startsWith("not-in-manifest")
							? message
							: `extension-invoke-refused: ${message}`,
					);
				}
				if (out.spawn_failed === true) {
					return errorResult(out.error ?? "extension failed to start");
				}
				// Stage 1.2 egress: the extension can echo tool results or
				// construct strings, so everything leaving the child is redacted
				/** @type {Set<string>} */
				const redactedKinds = new Set();
				const safeValue = redactValue(out.value, redactedKinds);
				const safeError =
					out.error === undefined ? undefined : redactText(out.error).text;
				const safeLogs = out.logs.map((line) => redactText(line).text);
				const stats = /** @type {Record<string, any>} */ (out.stats);
				addAuditEntry(db, {
					actor: "agent",
					action: "mcp-invoke-extension",
					params: JSON.stringify({
						extension_id: row.id,
						version: row.version,
						bundle_hash: row.bundle_hash,
						entry_sha256: entrySha256,
						case_id: case_id ?? null,
						wall_clock_ms: wall_clock_ms ?? null,
						tool_calls: stats.tool_calls,
						send_calls: stats.send_calls,
						tool_result_bytes: stats.tool_result_bytes,
					}),
					resultSummary: `extension ${row.id}@${row.version}: ${stats.tool_calls} tool call(s), ${stats.send_calls} send(s), ${stats.duration_ms}ms${stats.cut ? `, cut (${stats.cut_reason ?? "log cap"})` : ""}`,
				});
				// Stage 4.1.5: the run record is evidence — stored redacted, and
				// attached to the case when the caller named one. Extensions
				// never write verdicts: no verdict table is touched here.
				const runId = recordExtensionRun(db, {
					row,
					ok: out.ok,
					...(safeError !== undefined ? { error: safeError } : {}),
					result: safeValue ?? null,
					durationMs: stats.duration_ms,
					toolCalls: stats.tool_calls,
					sendCalls: stats.send_calls,
				});
				if (case_id !== undefined) {
					attachEvidenceLink(db, {
						investigationId: case_id,
						kind: "extension_run",
						evidenceId: runId,
						role: "proof",
						note: `extension ${row.id}@${row.version}`,
					});
				}
				return jsonResult({
					ok: out.ok,
					extension: `${row.id}@${row.version}`,
					run_id: runId,
					...(safeError !== undefined ? { error: safeError } : {}),
					result: resultFieldFor(safeValue, 64 * 1024),
					...(redactedKinds.size > 0
						? { redacted: [...redactedKinds].sort() }
						: {}),
					logs: safeLogs,
					stats,
				});
			} finally {
				busy = false;
			}
		},
	);
}
