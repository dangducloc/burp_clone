// Code-mode MCP tools: run_code (the sandbox) and get_code_api (its docs).
//
// run_code is one more guarded MCP tool, not a new surface: the script runs
// in a throwaway child process that holds no engine state, and every
// bc.<tool>(args) call is answered by the real registered tool handlers via
// ./mirror.js — the shared sender, the ADR-9 scope block, flow recording and
// the audit trail apply exactly as for a direct tool call. What code mode
// changes is the *execution model* (loops and aggregates in a sandbox, one
// round trip), never the guards (ADR-7/ADR-14).
//
// The code itself is the confirmation card: the client shows the script
// before the operator approves the call, and the audit entry carries its
// sha256 alongside the budgets and call counts.

import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { z } from "zod";
import {
	createExecutionContext,
	runWithExecutionContext,
} from "../../pipeline/execution.js";
import { addAuditEntry } from "../../store/repo.js";
import { redactText, redactValue } from "../../tools/redact.js";
import { errorResult, jsonResult } from "../mcp_result.js";
import { buildFacadeDoc } from "./facade_doc.js";
import { createMirrorClient } from "./mirror.js";
import { CODE_MODE_DEFAULTS, runScript } from "./runtime.js";

/** The script itself never exceeds this (the audit hash covers the rest). */
const CODE_MAX_CHARS = 32 * 1024;

/**
 * Wraps the script's return value for the tool payload: values that fit the
 * output budget go through as-is, bigger ones as a marked preview.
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
 * Registers the code-mode tools on an MCP server.
 * @param {import("@modelcontextprotocol/sdk/server/mcp.js").McpServer} server
 * @param {{
 *   db: import("better-sqlite3").Database,
 *   blobStore: import("../../store/blobs.js").BlobStore | null,
 *   codeMode?: Partial<import("./runtime.js").CodeModeCaps>,
 * }} ctx
 */
export function registerCodeModeTools(server, { db, blobStore, codeMode }) {
	const caps = { ...CODE_MODE_DEFAULTS, ...codeMode };
	// one mirror per owning server, held in this closure: its database and
	// scope rules are exactly this server's, for this server's lifetime
	const mirror = createMirrorClient({ db, blobStore });
	// one sandbox at a time keeps the budgets unambiguous
	let busy = false;
	/** @type {Promise<string> | null} */
	let docPromise = null;

	server.registerTool(
		"get_code_api",
		{
			title: "Get the code-mode API",
			description:
				"Return the facade documentation for run_code: every bc.<tool>(args) call " +
				"available inside a script, with its arguments. Fetch once, then write scripts.",
			inputSchema: {},
		},
		async () => {
			docPromise ??= buildFacadeDoc(mirror);
			return jsonResult({ api: await docPromise });
		},
	);

	server.registerTool(
		"run_code",
		{
			title: "Run code (sandboxed)",
			description:
				"Run a short JavaScript program that drives the other tools through the bc facade — " +
				"loops, filters and aggregates inside a sandbox and returns one result, instead of " +
				"one tool call per step. Fetch the API with get_code_api first. The sandbox has no " +
				"filesystem and no network of its own: every bc.* call is answered by the real tool, " +
				"so scope, recording and audit apply unchanged. An out-of-scope send is refused by " +
				"the engine exactly like a direct send_request. Budgets (wall clock, sends, tool " +
				"calls, output, logs) cut the run and are reported in stats.",
			inputSchema: {
				code: z
					.string()
					.min(1)
					.max(CODE_MAX_CHARS)
					.describe(
						"JavaScript to run. Top-level `return` is allowed (the script is wrapped " +
							"in an async function). Call tools as " +
							"`const flows = await bc.list_flows({ limit: 50 });` — each returns " +
							"{ ok, data?, error? } and never throws on tool-level failure.",
					),
				timeout_ms: z
					.number()
					.int()
					.min(1000)
					.max(120_000)
					.optional()
					.describe(
						"Wall-clock budget for the whole run (default 30000, max 120000).",
					),
				max_sends: z
					.number()
					.int()
					.min(0)
					.max(100)
					.optional()
					.describe(
						"How many send_request calls the script may make (default 20; 0 disables sends).",
					),
			},
		},
		/** @param {{ code: string, timeout_ms?: number, max_sends?: number }} args */
		async ({ code, timeout_ms, max_sends }) => {
			if (busy) {
				return errorResult("a code run is in progress — wait for it to finish");
			}
			busy = true;
			try {
				// per-call budgets can only lower the caps, never raise them
				const timeoutMs = Math.min(
					timeout_ms ?? caps.timeoutMs,
					caps.timeoutMs,
				);
				const maxSends = Math.min(max_sends ?? caps.maxSends, caps.maxSends);
				const sha256 = createHash("sha256").update(code).digest("hex");
				const controller = new AbortController();
				const execution = createExecutionContext({
					actor: "agent",
					source: "code-mode",
					maxRequests: maxSends,
					signal: controller.signal,
				});

				const client = await mirror;
				/** @type {import("./runtime.js").RunResult} */
				let out;
				try {
					out = await runScript({
						code,
						timeoutMs,
						execution,
						abort: () => controller.abort(),
						maxToolCalls: caps.maxToolCalls,
						maxOutputBytes: caps.maxOutputBytes,
						maxLogBytes: caps.maxLogBytes,
						callTool: async (name, args) => {
							try {
								const res = await runWithExecutionContext(execution, () =>
									client.callTool({ name, arguments: args }),
								);
								const text =
									/** @type {{ content?: Array<{ text?: string }> }} */ (res)
										.content?.[0]?.text ?? "";
								return { text, isError: res.isError === true };
							} catch (err) {
								// unknown tool name or protocol error — a tool-level
								// failure for the script, not a crash
								return {
									text: err instanceof Error ? err.message : String(err),
									isError: true,
								};
							}
						},
					});
				} catch (err) {
					// runScript only throws before the child ever ran
					return errorResult(
						`code mode failed to start: ${err instanceof Error ? err.message : String(err)}`,
					);
				}
				if (out.spawn_failed === true) {
					return errorResult(out.error ?? "code mode failed to start");
				}
				// Stage 1.2: everything leaving the child is egress — the
				// script can echo tool results (redacted upstream, but the
				// script may also construct secrets). Redact every string:
				// the result value, the error, and the log lines.
				/** @type {Set<string>} */
				const redactedKinds = new Set();
				const safeValue = redactValue(out.value, redactedKinds);
				const safeError =
					out.error === undefined ? undefined : redactText(out.error).text;
				const safeLogs = out.logs.map((line) => redactText(line).text);

				// every run leaves one entry; each send keeps its own mcp-send
				addAuditEntry(db, {
					actor: "agent",
					action: "mcp-run-code",
					params: JSON.stringify({
						sha256,
						code_bytes: Buffer.byteLength(code),
						timeout_ms: timeoutMs,
						max_sends: maxSends,
						tool_calls: out.stats.tool_calls,
						send_calls: out.stats.send_calls,
						tool_result_bytes: out.stats.tool_result_bytes,
					}),
					resultSummary: `code run: ${out.stats.tool_calls} tool call(s), ${out.stats.send_calls} send(s), ${out.stats.duration_ms}ms${out.stats.cut ? `, cut (${out.stats.cut_reason ?? "log cap"})` : ""}`,
				});
				return jsonResult({
					ok: out.ok,
					...(safeError !== undefined ? { error: safeError } : {}),
					result: resultFieldFor(safeValue, caps.maxOutputBytes),
					...(redactedKinds.size > 0
						? { redacted: [...redactedKinds].sort() }
						: {}),
					logs: safeLogs,
					stats: out.stats,
				});
			} finally {
				busy = false;
			}
		},
	);
}
