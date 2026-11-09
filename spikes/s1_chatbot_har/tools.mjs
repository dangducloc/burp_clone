// S1 spike tools: search_history + get_response over the spike database.
// Throwaway code — reads the DB directly through engine's store modules so no
// new dependencies are needed. The tool output rules that matter for the
// go/no-go measurement:
//   - search_history NEVER returns bodies, only summaries
//   - get_response hard-caps the body at max_bytes (default 4096, cap 16384)
//   - credential header values are redacted, names stay visible

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BlobStore, decodeText } from "../../engine/store/blobs.js";
import {
	getFlow,
	getFlowBody,
	listFlows,
	openDb,
	searchFlows,
} from "../../engine/store/repo.js";

const DATA_DIR = join(dirname(fileURLToPath(import.meta.url)), "data");

/** @returns {{ db: import("better-sqlite3").Database, blobs: BlobStore }} */
export function openSpikeDb() {
	const db = openDb(join(DATA_DIR, "s1.sqlite"));
	const blobs = new BlobStore(join(DATA_DIR, "blobs"));
	return { db, blobs };
}

/** @param {number} tsMs */
function iso(tsMs) {
	return new Date(tsMs).toISOString();
}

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

/** OpenAI tool schema for search_history. */
export const SEARCH_HISTORY_SCHEMA = {
	type: "function",
	function: {
		name: "search_history",
		description:
			"Search the recorded HTTP traffic (request/response history). " +
			"Full-text search over hosts, URLs, headers and body text when `query` is given; " +
			"list the most recent flows when it is not. Returns summaries only — use " +
			"get_response with a flow id to read an actual response.",
		parameters: {
			type: "object",
			properties: {
				query: {
					type: "string",
					description:
						"Full-text search terms (e.g. a path fragment, header value, body text).",
				},
				host: {
					type: "string",
					description: "Filter by exact host name (e.g. localhost).",
				},
				limit: {
					type: "integer",
					description: "Max rows to return (1-50, default 20).",
				},
			},
		},
	},
};

/** OpenAI tool schema for get_response. */
export const GET_RESPONSE_SCHEMA = {
	type: "function",
	function: {
		name: "get_response",
		description:
			"Read one recorded HTTP exchange: response head + response body (truncated " +
			"to max_bytes), plus the request line. Use after search_history to inspect " +
			"a specific flow id.",
		parameters: {
			type: "object",
			properties: {
				flow_id: {
					type: "integer",
					description: "Flow id from search_history results.",
				},
				max_bytes: {
					type: "integer",
					description: "Body bytes to return (default 4096, hard cap 16384).",
				},
			},
			required: ["flow_id"],
		},
	},
};

export const TOOL_SCHEMAS = [SEARCH_HISTORY_SCHEMA, GET_RESPONSE_SCHEMA];

/**
 * @param {import("better-sqlite3").Database} db
 * @param {unknown} args
 * @returns {string} JSON tool output
 */
export function runSearchHistory(db, args) {
	const a = /** @type {{ query?: string, host?: string, limit?: number }} */ (
		args ?? {}
	);
	const limit = Math.min(Math.max(a.limit ?? 20, 1), 50);
	let rows;
	if (a.query !== undefined && a.query !== "") {
		// searchFlows has no host parameter — filter after the FTS ranking
		const hits = searchFlows(db, a.query, { limit: 100 });
		rows = (
			a.host !== undefined ? hits.filter((f) => f.host === a.host) : hits
		).slice(0, limit);
	} else {
		rows = listFlows(db, { host: a.host, limit });
	}
	// counting Set-Cookie occurrences in the stored head — summaries stay
	// body-free but must answer "which flow set cookies" style questions
	const setCookieCount = (head) =>
		head === null ? 0 : (String(head).match(/[Ss]et-[Cc]ookie:/g) ?? []).length;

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
 * @param {import("better-sqlite3").Database} db
 * @param {BlobStore} blobs
 * @param {unknown} args
 * @returns {string} JSON tool output
 */
export function runGetResponse(db, blobs, args) {
	const a = /** @type {{ flow_id?: number, max_bytes?: number }} */ (
		args ?? {}
	);
	const id = Number(a.flow_id);
	const flow = getFlow(db, id);
	if (flow === undefined || Number.isNaN(id)) {
		return JSON.stringify({ error: `no flow with id ${a.flow_id}` });
	}
	const maxBytes = Math.min(Math.max(a.max_bytes ?? 4096, 64), 16384);
	const resBody = getFlowBody(db, blobs, id, "res");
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
			head: redactHead(decodeText(flow.req_head)),
		},
		response: {
			status: flow.status,
			head:
				flow.res_head === null ? null : redactHead(decodeText(flow.res_head)),
			content_type: flow.res_content_type,
			body,
			body_len: resBody?.length ?? 0,
			truncated,
		},
	});
}

/**
 * Executes a tool call by name.
 * @param {{ db: import("better-sqlite3").Database, blobs: BlobStore }} ctx
 * @param {string} name
 * @param {unknown} args
 * @returns {string}
 */
export function runTool(ctx, name, args) {
	switch (name) {
		case "search_history":
			return runSearchHistory(ctx.db, args);
		case "get_response":
			return runGetResponse(ctx.db, ctx.blobs, args);
		default:
			return JSON.stringify({ error: `unknown tool: ${name}` });
	}
}
