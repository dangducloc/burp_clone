// MCP discovery tools: read-only views over what the engine already stores.
//
// Every tool here answers a question the model cannot answer on its own
// ("is this host in scope?", "did the OAST token come back?", "what did
// the last Intruder job match?"). None of them sends a request or writes
// state — the same read-only contract as ./mcp_tools_read.js (ADR-14).
//
// Values that are credentials stay out: a macro's request bytes and its
// extracted token map are names-only here, and an Intruder job's template
// is metadata-only. The model asks for the bytes it needs explicitly
// (get_flow) instead of having every listing leak a session cookie.
import { z } from "zod";
import { matchScope } from "../pipeline/scope.js";
import {
	listAuditEntries,
	listBrowserEvents,
	listDomSinkEvents,
	listIntruderJobs,
	listIntruderResults,
	listMacros,
	listOastInteractions,
	listOastTokens,
	listScopeRules,
} from "../store/repo.js";
import { errorResult, jsonResult } from "./mcp_result.js";
import { serializeOastInteraction } from "./rest_serialize.js";

/**
 * @param {import("@modelcontextprotocol/sdk/server/mcp.js").McpServer} server
 * @param {{ db: import("better-sqlite3").Database, blobStore: import("../store/blobs.js").BlobStore | null }} ctx
 */
export function registerDiscoveryTools(server, { db }) {
	registerScopeTools(server, db);
	registerEvidenceTools(server, db);
	registerJobTools(server, db);
}

/**
 * Scope and audit: the rules that decide what may be sent, and who sent what.
 * @param {import("@modelcontextprotocol/sdk/server/mcp.js").McpServer} server
 * @param {import("better-sqlite3").Database} db
 */
function registerScopeTools(server, db) {
	server.registerTool(
		"check_scope",
		{
			title: "Check scope",
			description:
				"Ask whether a URL is in the engagement scope — the same matcher the " +
				"sender uses to block out-of-scope traffic (ADR-9). Give a full url, " +
				"or a host plus an optional path.",
			inputSchema: {
				url: z
					.string()
					.max(2048)
					.optional()
					.describe("The absolute URL to check, e.g. https://lab.test/admin."),
				host: z
					.string()
					.max(253)
					.optional()
					.describe("Hostname to check when there is no full URL."),
				path: z
					.string()
					.max(2048)
					.optional()
					.describe("Path + query to check with `host` (defaults to /)."),
			},
		},
		async ({ url, host, path }) => {
			let targetHost = host;
			let targetPath = path ?? "/";
			let scheme = "";
			let port = null;
			if (url !== undefined && url !== "") {
				let parsed;
				try {
					parsed = new URL(url);
				} catch {
					return errorResult(`not a valid URL: ${url}`);
				}
				targetHost = parsed.hostname;
				targetPath = `${parsed.pathname}${parsed.search}`;
				scheme = parsed.protocol.replace(":", "");
				port = parsed.port === "" ? null : Number(parsed.port);
			}
			if (targetHost === undefined || targetHost === "") {
				return errorResult("give a url, or a host");
			}
			const rules = listScopeRules(db);
			return jsonResult({
				host: targetHost,
				path: targetPath,
				...(scheme === "" ? {} : { scheme }),
				...(port === null ? {} : { port }),
				in_scope: matchScope(rules, targetHost, targetPath),
				rules: rules.map((rule) => ({
					id: rule.id,
					kind: rule.kind,
					host_regex: rule.host_regex,
					path_regex: rule.path_regex,
					enabled: rule.enabled,
					note: rule.note,
				})),
			});
		},
	);

	server.registerTool(
		"list_audit_entries",
		{
			title: "List audit entries",
			description:
				"List the audit log (newest first): who did what, with the flow id and " +
				"the result summary. Every send and every parked POC leaves one.",
			inputSchema: {
				limit: z.number().int().min(1).max(500).default(50),
				action: z
					.string()
					.max(64)
					.optional()
					.describe("Filter by action, e.g. mcp-send or repeater-poc-save."),
				actor: z.enum(["user", "agent", "system"]).optional(),
			},
		},
		async ({ limit, action, actor }) => {
			const entries = listAuditEntries(db, limit).filter(
				(entry) =>
					(action === undefined || entry.action === action) &&
					(actor === undefined || entry.actor === actor),
			);
			return jsonResult(entries);
		},
	);
}

/**
 * The evidence tables: OAST callbacks, DOM sink hits and browser events.
 * @param {import("@modelcontextprotocol/sdk/server/mcp.js").McpServer} server
 * @param {import("better-sqlite3").Database} db
 */
function registerEvidenceTools(server, db) {
	server.registerTool(
		"list_oast_payloads",
		{
			title: "List OAST payloads",
			description:
				"List the out-of-band payload tokens handed out so far, with their note, " +
				"label and the flow they belong to. Use the token to correlate callbacks.",
			inputSchema: {
				limit: z.number().int().min(1).max(500).default(50),
				offset: z.number().int().min(0).default(0),
			},
		},
		async ({ limit, offset }) => {
			const rows = listOastTokens(db, { limit, offset });
			return jsonResult(
				rows.map((row) => ({
					id: row.id,
					token: row.token,
					note: row.note,
					label: row.label,
					flow_id: row.flow_id,
					ts_ms: row.ts_ms,
				})),
			);
		},
	);

	server.registerTool(
		"list_oast_interactions",
		{
			title: "List OAST interactions",
			description:
				"List out-of-band callbacks (newest first). A callback on an unknown token " +
				"is still evidence — it is reported with known=false.",
			inputSchema: {
				limit: z.number().int().min(1).max(500).default(50),
				offset: z.number().int().min(0).default(0),
				token: z
					.string()
					.max(128)
					.optional()
					.describe("Only callbacks for this token value."),
			},
		},
		async ({ limit, offset, token }) => {
			const rows = listOastInteractions(db, {
				limit,
				offset,
				...(token !== undefined ? { token } : {}),
			});
			return jsonResult(rows.map((row) => serializeOastInteraction(row)));
		},
	);

	server.registerTool(
		"list_dom_sinks",
		{
			title: "List DOM sink events",
			description:
				"List DOM sink assignments the browser extension reported (innerHTML, eval, " +
				"setAttribute:onclick …) — a page putting attacker-controlled data into " +
				"the DOM. Values are capped and untrusted.",
			inputSchema: {
				limit: z.number().int().min(1).max(500).default(50),
				offset: z.number().int().min(0).default(0),
				flow_id: z
					.number()
					.int()
					.positive()
					.optional()
					.describe("Only events linked to this flow."),
			},
		},
		async ({ limit, offset, flow_id }) => {
			const rows = listDomSinkEvents(db, {
				limit,
				offset,
				...(flow_id !== undefined ? { flowId: flow_id } : {}),
			});
			return jsonResult(rows);
		},
	);

	server.registerTool(
		"list_browser_events",
		{
			title: "List browser events",
			description:
				"List browser-side events (request correlation, blocked navigation) with " +
				"the flow they belong to.",
			inputSchema: {
				limit: z.number().int().min(1).max(500).default(50),
				flow_id: z
					.number()
					.int()
					.positive()
					.optional()
					.describe("Only events linked to this flow."),
			},
		},
		async ({ limit, flow_id }) => {
			const rows = listBrowserEvents(db, {
				limit,
				...(flow_id !== undefined ? { flowId: flow_id } : {}),
			});
			return jsonResult(rows);
		},
	);
}

/**
 * The stored jobs: macros and Intruder runs.
 * @param {import("@modelcontextprotocol/sdk/server/mcp.js").McpServer} server
 * @param {import("better-sqlite3").Database} db
 */
function registerJobTools(server, db) {
	server.registerTool(
		"list_macros",
		{
			title: "List macros",
			description:
				"List stored macros (login sequences with extraction rules). The request " +
				"bytes and the extracted token values stay out — only the rule names, " +
				"patterns and the last run's outcome are returned.",
			inputSchema: {},
		},
		async () => {
			const rows = listMacros(db).map((row) => ({
				id: row.id,
				ts_ms: row.ts_ms,
				name: row.name,
				notes: row.notes,
				extractions: JSON.parse(row.extractions),
				token_names: Object.keys(JSON.parse(row.tokens)),
				last_run_ms: row.last_run_ms,
				last_status: row.last_status,
				last_error: row.last_error,
			}));
			return jsonResult(rows);
		},
	);

	server.registerTool(
		"list_intruder_jobs",
		{
			title: "List Intruder jobs",
			description:
				"List Intruder jobs (newest first) with their target, mode and progress. " +
				"The request template and the payload list stay out.",
			inputSchema: {
				limit: z.number().int().min(1).max(200).default(50),
				offset: z.number().int().min(0).default(0),
			},
		},
		async ({ limit, offset }) => {
			const rows = listIntruderJobs(db, { limit, offset }).map((row) => ({
				id: row.id,
				ts_ms: row.ts_ms,
				state: row.state,
				mode: row.mode,
				scheme: row.scheme,
				host: row.host,
				port: row.port,
				method: row.method,
				target: row.target,
				positions: row.positions,
				payload_count: row.payload_count,
				total: row.total,
				completed: row.completed,
				matched: row.matched,
				baseline_status: row.baseline_status,
				baseline_len: row.baseline_len,
				error: row.error,
			}));
			return jsonResult(rows);
		},
	);

	server.registerTool(
		"get_intruder_results",
		{
			title: "Get Intruder results",
			description:
				"List the results of one Intruder job: the payload, the status, the " +
				"response length, the diff against the baseline and whether it matched. " +
				"Use matched_only to keep only the hits.",
			inputSchema: {
				job_id: z.number().int().positive(),
				limit: z.number().int().min(1).max(1000).default(100),
				offset: z.number().int().min(0).default(0),
				matched_only: z.boolean().default(false),
				sort: z
					.enum(["seq", "position", "status", "res_len", "diff"])
					.default("seq"),
				order: z.enum(["asc", "desc"]).default("asc"),
			},
		},
		async ({ job_id, limit, offset, matched_only, sort, order }) => {
			const rows = listIntruderResults(db, job_id, {
				limit,
				offset,
				matchedOnly: matched_only,
				sort,
				order,
			});
			return jsonResult(rows);
		},
	);
}
