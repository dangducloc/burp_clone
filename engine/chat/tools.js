// Read-tool executors for the chatbot (M8) — engine side of the tool
// contract whose schemas live in agent/tools_schema.js.
//
// Output rules (proven in the S1 eval, ADR-S1):
//   - search_history NEVER returns bodies, only summaries (with a
//     set_cookies count so cookie questions resolve without pulling bodies)
//   - get_response / diff_responses hard-cap the body at max_bytes
//   - credential header values are redacted; names stay visible, and
//     Set-Cookie keeps its cookie NAMES while values are redacted
//     (redacting the whole value erased cookie names and made those
//     questions unanswerable — that bug cost the spike its first iteration)
//
// Executors are pure functions of (ctx, args) → JSON string so tests can
// run them against a temp DB without a provider.

import { decodeText } from "../store/blobs.js";
import {
	getFlow,
	getFlowBody,
	listFlows,
	listSitemapRows,
	searchFlows,
} from "../store/repo.js";
import { runGetEndpointContext } from "./context.js";
import { runGetScanPlan } from "./scan.js";
import { runGetScanFindings, runListScanJobs } from "./scans.js";

/** @typedef {import("better-sqlite3").Database} Database */
/** @typedef {{ db: Database, blobStore: import("../store/blobs.js").BlobStore | null }} ToolCtx */

const REDACTED = "(redacted)";
/** Header names whose values are secrets; values are redacted, names stay. */
const SECRET_HEADERS = new Set([
	"authorization",
	"cookie",
	"set-cookie",
	"x-api-key",
	"proxy-authorization",
]);

/**
 * Redacts values of credential headers in a raw head text (lines only, the
 * request/status line is kept). Set-Cookie values keep their cookie NAMES —
 * "which cookies were set" is a legitimate question — and lose their values.
 * @param {string} head
 */
function redactHead(head) {
	return head
		.split(/\r?\n/)
		.map((line) => {
			const sep = line.indexOf(":");
			if (sep === -1) return line;
			const name = line.slice(0, sep).trim().toLowerCase();
			const value = line.slice(sep + 1);
			if (name === "set-cookie") {
				return `${line.slice(0, sep)}:${value.replaceAll(/([^=;]+)=([^;]*)/g, "$1=(redacted)")}`;
			}
			return SECRET_HEADERS.has(name)
				? `${line.slice(0, sep)}: ${REDACTED}`
				: line;
		})
		.join("\n");
}

/** @param {number} tsMs */
function iso(tsMs) {
	return new Date(tsMs).toISOString();
}

/** @param {string | Buffer | null} head */
function headText(head) {
	return head === null ? "" : (decodeText(/** @type {Buffer} */ (head)) ?? "");
}

/**
 * Summaries only — never bodies. The host filter runs after the FTS ranking
 * because searchFlows has no host parameter.
 * @param {ToolCtx} ctx
 * @param {{ query?: string, host?: string, limit?: number }} args
 * @returns {string} JSON
 */
export function runSearchHistory(ctx, args) {
	const limit = Math.min(Math.max(args.limit ?? 20, 1), 50);
	/** @type {ReturnType<typeof listFlows>} */
	let rows;
	if (args.query !== undefined && args.query !== "") {
		const hits = searchFlows(ctx.db, args.query, { limit: 100 });
		rows = (
			args.host !== undefined ? hits.filter((f) => f.host === args.host) : hits
		).slice(0, limit);
	} else {
		rows = listFlows(ctx.db, { host: args.host, limit });
	}
	// counting Set-Cookie occurrences in the stored head — summaries stay
	// body-free but must answer "which flow set cookies" style questions
	/** @param {Buffer | string | null} head */
	const setCookieCount = (head) =>
		(headText(head).match(/[Ss]et-[Cc]ookie:/g) ?? []).length;
	return JSON.stringify(
		rows.map((f) => ({
			id: f.id,
			ts: iso(f.ts_ms),
			method: f.method,
			url: `${f.scheme}://${f.host}:${f.port}${f.target}`,
			status: f.status,
			res_content_type: f.res_content_type,
			res_body_len: f.res_body_len,
			set_cookies: setCookieCount(f.res_head),
			source: f.source,
		})),
	);
}

/**
 * One exchange: request line + redacted heads + request body, and the
 * truncated response body — max_bytes applies per side.
 * @param {ToolCtx} ctx
 * @param {{ flow_id: number, max_bytes?: number }} args
 * @returns {string} JSON
 */
export function runGetResponse(ctx, args) {
	const id = Number(args.flow_id);
	const flow = getFlow(ctx.db, id);
	if (flow === undefined || Number.isNaN(id)) {
		return JSON.stringify({ error: `no flow with id ${args.flow_id}` });
	}
	const maxBytes = Math.min(Math.max(args.max_bytes ?? 4096, 64), 16384);
	// max_bytes applies per side — request and response each get it, the
	// loop's per-question output budget is what bounds the total
	const reqBody = getFlowBody(ctx.db, ctx.blobStore, id, "req");
	const reqTruncated = reqBody !== null && reqBody.length > maxBytes;
	const reqText =
		reqBody === null
			? null
			: decodeText(reqTruncated ? reqBody.subarray(0, maxBytes) : reqBody);
	const resBody = getFlowBody(ctx.db, ctx.blobStore, id, "res");
	const truncated = resBody !== null && resBody.length > maxBytes;
	const body =
		resBody === null
			? null
			: decodeText(truncated ? resBody.subarray(0, maxBytes) : resBody);
	return JSON.stringify({
		id,
		request: {
			method: flow.method,
			url: `${flow.scheme}://${flow.host}:${flow.port}${flow.target}`,
			head: redactHead(headText(flow.req_head)),
			body: reqText,
			body_len: reqBody?.length ?? 0,
			truncated: reqTruncated,
		},
		response: {
			status: flow.status,
			head: flow.res_head === null ? null : redactHead(headText(flow.res_head)),
			content_type: flow.res_content_type,
			body,
			body_len: resBody?.length ?? 0,
			truncated,
		},
	});
}

/**
 * Lite sitemap: the same grouped rows the Sitemap tab shows.
 * @param {ToolCtx} ctx
 * @param {{ host?: string, limit?: number }} args
 * @returns {string} JSON
 */
export function runGetSitemap(ctx, args) {
	const limit = Math.min(Math.max(args.limit ?? 100, 1), 300);
	const rows = listSitemapRows(
		ctx.db,
		args.host !== undefined ? { host: args.host } : {},
	);
	return JSON.stringify(
		rows.slice(0, limit).map((r) => ({
			scheme: r.scheme,
			host: r.host,
			port: r.port,
			method: r.method,
			target: r.target,
			count: r.count,
			last_ts: iso(r.last_ts),
			statuses: r.statuses,
		})),
	);
}

/**
 * Lite comparison: both exchanges side by side (the model does the actual
 * diffing — lite form, no text-diff engine).
 * @param {ToolCtx} ctx
 * @param {{ flow_id_a: number, flow_id_b: number, max_bytes?: number }} args
 * @returns {string} JSON
 */
export function runDiffResponses(ctx, args) {
	const a = JSON.parse(
		runGetResponse(ctx, { ...args, flow_id: args.flow_id_a }),
	);
	const b = JSON.parse(
		runGetResponse(ctx, { ...args, flow_id: args.flow_id_b }),
	);
	return JSON.stringify({
		a: a.error !== undefined ? { error: a.error } : a,
		b: b.error !== undefined ? { error: b.error } : b,
	});
}

/**
 * @type {Record<string, (ctx: ToolCtx, args: any) => string>}
 */
export const EXECUTORS = {
	search_history: runSearchHistory,
	get_response: runGetResponse,
	get_endpoint_context: runGetEndpointContext,
	get_scan_plan: runGetScanPlan,
	list_scan_jobs: runListScanJobs,
	get_scan_findings: runGetScanFindings,
	get_sitemap: runGetSitemap,
	diff_responses: runDiffResponses,
};
