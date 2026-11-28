// The Repeater POC queue (ADR-24): a prepared request that is parked for the
// operator's Repeater instead of being sent.
//
// The MCP server runs in its own process, so it cannot reach the UI's
// in-memory tabs. The hand-off therefore travels through the project
// database: the bytes are parked in `repeater_poc` and the UI picks them up
// (through the REST API) when it looks for pending POCs.
//
// Two rules live here, not in the callers:
//   1. the request must be routable (a complete head + a Host) — a POC that
//      the Repeater could not send is not a POC;
//   2. the target must be in scope (ADR-9 tier 2) — the engine refuses to
//      prepare an attack for a host outside the engagement, exactly like the
//      shared sender refuses to open the connection.
//
// Parking a POC sends nothing.

import { findHeadEnd, parseRequest, resolveTarget } from "../http/parser.js";
import { matchScope } from "../pipeline/scope.js";
import {
	InvalidRequestError,
	OutOfScopeError,
} from "../pipeline/send_errors.js";
import { explicitPort } from "../pipeline/send_io.js";
import { storeBody } from "../store/blobs.js";
import {
	addRepeaterPoc,
	claimRepeaterPocs,
	getRepeaterPocBody,
	listRepeaterPocs,
	listScopeRules,
} from "../store/repo.js";

/**
 * @typedef {Object} ParkPocInput
 * @property {Buffer} raw - the exact request bytes (head + body)
 * @property {string} [name] - the Repeater tab label
 * @property {"http" | "https"} [scheme] - hint when the request states none
 * @property {number} [port] - hint when the request states none
 * @property {number | null} [flowId] - the flow the request came from
 * @property {string} [notes] - what the POC demonstrates
 * @property {boolean} [requireScope] - default true: park only in-scope targets
 */

/**
 * @typedef {Object} ParkedPoc
 * @property {number} id
 * @property {string} name
 * @property {string} scheme
 * @property {number | null} port
 * @property {string} host
 * @property {string} target
 * @property {string} method
 */

/**
 * Parks one request for the Repeater. Nothing is sent.
 * @param {object} opts
 * @param {import("better-sqlite3").Database} opts.db
 * @param {import("../store/blobs.js").BlobStore | null} [opts.blobStore]
 * @param {ParkPocInput} opts.poc
 * @returns {ParkedPoc}
 */
export function parkRepeaterPoc({ db, blobStore = null, poc }) {
	if (findHeadEnd(poc.raw) === -1) {
		throw new InvalidRequestError(
			"request head is not terminated (missing blank line after headers)",
		);
	}
	const req = parseRequest(poc.raw);
	const target = resolveTarget(req);
	if (target === null) {
		throw new InvalidRequestError(
			"cannot route request: no absolute-form target or Host header",
		);
	}
	// scheme/port resolution mirrors the shared sender (send_one.js): an
	// absolute-form target wins, then the caller's hint, then the default
	const absoluteForm =
		req.target !== undefined && /^https?:\/\//i.test(req.target);
	const scheme =
		!absoluteForm && poc.scheme !== undefined
			? poc.scheme
			: req.target?.startsWith("https://")
				? "https"
				: "http";
	const requestPort = explicitPort(req);
	const port =
		requestPort ?? poc.port ?? (scheme === "https" ? 443 : target.port);
	const path = target.path;

	if (poc.requireScope !== false) {
		const inScope = matchScope(listScopeRules(db), target.host, path);
		if (!inScope) {
			throw new OutOfScopeError({ ...target, port });
		}
	}

	const method = req.method ?? "GET";
	const head = poc.raw.subarray(0, req.headEnd);
	const body = storeBody(blobStore, poc.raw.subarray(req.headEnd));
	const name =
		poc.name !== undefined && poc.name !== ""
			? poc.name
			: `${method} ${path}`.slice(0, 80);
	const id = addRepeaterPoc(db, {
		name,
		scheme,
		port: requestPort ?? poc.port ?? null,
		host: target.host,
		target: path,
		method,
		reqHead: head,
		reqBody: body,
		flowId: poc.flowId ?? null,
		notes: poc.notes ?? "",
	});
	return { id, name, scheme, port, host: target.host, target: path, method };
}

/**
 * The parked POCs as metadata (no request bytes) — the list view.
 * @param {object} opts
 * @param {import("better-sqlite3").Database} opts.db
 * @param {number} [opts.limit]
 * @param {boolean | null} [opts.claimed] - null = every row
 * @returns {Array<{ id: number, name: string, scheme: string, port: number | null, host: string, target: string, method: string, notes: string, flow_id: number | null, claimed_at: number | null }>}
 */
export function listRepeaterPocSummaries({ db, limit = 50, claimed = null }) {
	return listRepeaterPocs(db, { limit, claimed }).map((row) => ({
		id: row.id,
		name: row.name,
		scheme: row.scheme,
		port: row.port,
		host: row.host,
		target: row.target,
		method: row.method,
		notes: row.notes,
		flow_id: row.flow_id,
		claimed_at: row.claimed_at,
	}));
}

/**
 * Takes the pending POCs (they are marked handed-off in the same
 * transaction) and returns them in the UI's shape.
 * @param {object} opts
 * @param {import("better-sqlite3").Database} opts.db
 * @param {import("../store/blobs.js").BlobStore | null} [opts.blobStore]
 * @param {number} [opts.limit]
 * @returns {Array<{ id: number, name: string, scheme: string, port: number | null, host: string, target: string, method: string, notes: string, flow_id: number | null, request_b64: string }>}
 */
export function takeRepeaterPocs({ db, blobStore = null, limit = 20 }) {
	const rows = claimRepeaterPocs(db, { limit });
	return rows.map((row) =>
		serializeRepeaterPoc(row, getRepeaterPocBody(db, blobStore, row.id)),
	);
}

/**
 * @param {import("../store/repo_repeater.js").RepeaterPocRow} row
 * @param {Buffer | null} body
 * @returns {{ id: number, name: string, scheme: string, port: number | null, host: string, target: string, method: string, notes: string, flow_id: number | null, request_b64: string }}
 */
function serializeRepeaterPoc(row, body) {
	const raw = Buffer.concat([row.req_head, body ?? Buffer.alloc(0)]);
	return {
		id: row.id,
		name: row.name,
		scheme: row.scheme,
		port: row.port,
		host: row.host,
		target: row.target,
		method: row.method,
		notes: row.notes,
		flow_id: row.flow_id,
		request_b64: raw.toString("base64"),
	};
}
