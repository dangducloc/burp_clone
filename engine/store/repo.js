import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";

const __dirname = dirname(fileURLToPath(import.meta.url));
const SCHEMA_PATH = join(__dirname, "schema.sql");

/**
 * @typedef {Object} FlowRow
 * @property {number} id
 * @property {number} ts
 * @property {string} source
 * @property {string} scheme
 * @property {string} host
 * @property {number} port
 * @property {string} method
 * @property {string} path
 * @property {"pending" | "complete" | "aborted" | "error"} state
 * @property {string | null} error
 * @property {number | null} status
 * @property {number | null} length
 * @property {number | null} duration_ms
 * @property {Buffer | null} req_raw
 * @property {Buffer | null} res_raw
 * @property {string | null} req_body_ref
 * @property {string | null} res_body_ref
 * @property {0 | 1} in_scope
 * @property {"raw" | "reconstructed"} fidelity
 * @property {string | null} tls_info
 * @property {string} tags
 * @property {string} notes
 * @property {number | null} parent_flow_id
 */

/**
 * @typedef {Object} AuditRow
 * @property {number} id
 * @property {number} ts
 * @property {"user" | "agent"} actor
 * @property {string} action
 * @property {string} params
 * @property {string} result_summary
 * @property {string | null} approved_by
 * @property {string | null} confirmed_hash
 * @property {number | null} flow_id
 */

/**
 * @typedef {Object} ConnEventRow
 * @property {number} id
 * @property {number} ts
 * @property {string} host
 * @property {number} port
 * @property {"tls_handshake_fail" | "client_reject" | "ws_upgrade" | "passthrough" | "timeout"} kind
 * @property {string | null} detail
 * @property {number | null} flow_id
 */

/**
 * @typedef {Object} ScopeRuleRow
 * @property {number} id
 * @property {"include" | "exclude"} kind
 * @property {string} host_regex
 * @property {string} path_regex
 * @property {0 | 1} enabled
 */

/**
 * Opens (and creates) the project database, applying pragmas and the v1 schema.
 * @param {string} dbPath - file path or ":memory:"
 * @returns {import("better-sqlite3").Database}
 */
export function openDb(dbPath) {
	const db = new Database(dbPath);
	db.pragma("journal_mode = WAL");
	db.pragma("foreign_keys = ON");
	db.exec(readFileSync(SCHEMA_PATH, "utf8"));
	return db;
}

/**
 * @typedef {Object} FlowInput
 * @property {string} source
 * @property {string} scheme
 * @property {string} host
 * @property {number} port
 * @property {string} method
 * @property {string} path
 * @property {Buffer | null} [reqRaw]
 * @property {number} [ts] - epoch ms, defaults to now
 * @property {boolean} [inScope]
 * @property {"raw" | "reconstructed"} [fidelity]
 * @property {number | null} [parentFlowId]
 */

/**
 * Inserts a flow in its initial `pending` state. Flows are append-only:
 * completion happens exactly once via {@link finishFlow}.
 * @param {import("better-sqlite3").Database} db
 * @param {FlowInput} flow
 * @returns {number} the new flow id
 */
export function createFlow(db, flow) {
	const info = db
		.prepare(
			`INSERT INTO flow (ts, source, scheme, host, port, method, path, state, req_raw, in_scope, fidelity, parent_flow_id)
			 VALUES (@ts, @source, @scheme, @host, @port, @method, @path, 'pending', @reqRaw, @inScope, @fidelity, @parentFlowId)`,
		)
		.run({
			ts: flow.ts ?? Date.now(),
			source: flow.source,
			scheme: flow.scheme,
			host: flow.host,
			port: flow.port,
			method: flow.method,
			path: flow.path,
			reqRaw: flow.reqRaw ?? null,
			inScope: flow.inScope ? 1 : 0,
			fidelity: flow.fidelity ?? "raw",
			parentFlowId: flow.parentFlowId ?? null,
		});
	return Number(info.lastInsertRowid);
}

/**
 * @typedef {Object} FlowFinish
 * @property {"complete" | "aborted" | "error"} [state] - defaults to "complete"
 * @property {string | null} [error]
 * @property {number | null} [status]
 * @property {number | null} [length]
 * @property {number | null} [durationMs]
 * @property {Buffer | null} [resRaw]
 * @property {string | null} [resBodyRef] - sha256 key of a blob file for large bodies
 */

/**
 * Terminal transition for a pending flow. Returns false if the flow was
 * already finished — after a terminal state a flow is immutable.
 * @param {import("better-sqlite3").Database} db
 * @param {number} id
 * @param {FlowFinish} [patch]
 * @returns {boolean} true when the transition was applied
 */
export function finishFlow(db, id, patch = {}) {
	const info = db
		.prepare(
			`UPDATE flow
			 SET state = @state, error = @error, status = @status, length = @length,
			     duration_ms = @durationMs, res_raw = @resRaw, res_body_ref = @resBodyRef
			 WHERE id = @id AND state = 'pending'`,
		)
		.run({
			id,
			state: patch.state ?? "complete",
			error: patch.error ?? null,
			status: patch.status ?? null,
			length: patch.length ?? null,
			durationMs: patch.durationMs ?? null,
			resRaw: patch.resRaw ?? null,
			resBodyRef: patch.resBodyRef ?? null,
		});
	return info.changes === 1;
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {number} id
 * @returns {FlowRow | undefined}
 */
export function getFlow(db, id) {
	return /** @type {FlowRow | undefined} */ (
		db.prepare("SELECT * FROM flow WHERE id = ?").get(id)
	);
}

/**
 * @typedef {Object} ListFlowOptions
 * @property {number} [limit] - defaults to 100
 * @property {number} [offset]
 * @property {string} [source]
 * @property {string} [host]
 * @property {boolean} [inScope]
 */

/**
 * @param {import("better-sqlite3").Database} db
 * @param {ListFlowOptions} [opts]
 * @returns {FlowRow[]}
 */
export function listFlows(db, opts = {}) {
	const limit = opts.limit ?? 100;
	const offset = opts.offset ?? 0;
	/** @type {string[]} */
	const where = [];
	/** @type {Record<string, unknown>} */
	const params = { limit, offset };
	if (opts.source !== undefined) {
		where.push("source = @source");
		params.source = opts.source;
	}
	if (opts.host !== undefined) {
		where.push("host = @host");
		params.host = opts.host;
	}
	if (opts.inScope !== undefined) {
		where.push("in_scope = @inScope");
		params.inScope = opts.inScope ? 1 : 0;
	}
	const sql = `SELECT * FROM flow${where.length > 0 ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY ts DESC, id DESC LIMIT @limit OFFSET @offset`;
	return /** @type {FlowRow[]} */ (db.prepare(sql).all(params));
}

/**
 * @typedef {Object} AuditEntry
 * @property {"user" | "agent"} actor
 * @property {string} action
 * @property {string} [params] - JSON string, defaults "{}"
 * @property {string} [resultSummary]
 * @property {string} [approvedBy]
 * @property {string} [confirmedHash]
 * @property {number | null} [flowId]
 * @property {number} [ts]
 */

/**
 * @param {import("better-sqlite3").Database} db
 * @param {AuditEntry} entry
 * @returns {number} the new audit_log id
 */
export function addAuditEntry(db, entry) {
	const info = db
		.prepare(
			`INSERT INTO audit_log (ts, actor, action, params, result_summary, approved_by, confirmed_hash, flow_id)
			 VALUES (@ts, @actor, @action, @params, @resultSummary, @approvedBy, @confirmedHash, @flowId)`,
		)
		.run({
			ts: entry.ts ?? Date.now(),
			actor: entry.actor,
			action: entry.action,
			params: entry.params ?? "{}",
			resultSummary: entry.resultSummary ?? "",
			approvedBy: entry.approvedBy ?? null,
			confirmedHash: entry.confirmedHash ?? null,
			flowId: entry.flowId ?? null,
		});
	return Number(info.lastInsertRowid);
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {number} [limit] - defaults to 100
 * @returns {AuditRow[]}
 */
export function listAuditEntries(db, limit = 100) {
	return /** @type {AuditRow[]} */ (
		db
			.prepare("SELECT * FROM audit_log ORDER BY ts DESC, id DESC LIMIT ?")
			.all(limit)
	);
}

/**
 * @typedef {Object} ConnEvent
 * @property {string} host
 * @property {number} port
 * @property {"tls_handshake_fail" | "client_reject" | "ws_upgrade" | "passthrough" | "timeout"} kind
 * @property {string | null} [detail]
 * @property {number | null} [flowId]
 * @property {number} [ts]
 */

/**
 * @param {import("better-sqlite3").Database} db
 * @param {ConnEvent} event
 * @returns {number} the new conn_event id
 */
export function addConnEvent(db, event) {
	const info = db
		.prepare(
			"INSERT INTO conn_event (ts, host, port, kind, detail, flow_id) VALUES (@ts, @host, @port, @kind, @detail, @flowId)",
		)
		.run({
			ts: event.ts ?? Date.now(),
			host: event.host,
			port: event.port,
			kind: event.kind,
			detail: event.detail ?? null,
			flowId: event.flowId ?? null,
		});
	return Number(info.lastInsertRowid);
}

/**
 * @typedef {Object} ScopeRuleInput
 * @property {"include" | "exclude"} kind
 * @property {string} hostRegex
 * @property {string} [pathRegex]
 * @property {boolean} [enabled]
 */

/**
 * @param {import("better-sqlite3").Database} db
 * @param {ScopeRuleInput} rule
 * @returns {number} the new scope_rule id
 */
export function addScopeRule(db, rule) {
	const info = db
		.prepare(
			"INSERT INTO scope_rule (kind, host_regex, path_regex, enabled) VALUES (@kind, @hostRegex, @pathRegex, @enabled)",
		)
		.run({
			kind: rule.kind,
			hostRegex: rule.hostRegex,
			pathRegex: rule.pathRegex ?? "",
			enabled: rule.enabled === false ? 0 : 1,
		});
	return Number(info.lastInsertRowid);
}

/**
 * @param {import("better-sqlite3").Database} db
 * @returns {ScopeRuleRow[]}
 */
export function listScopeRules(db) {
	return /** @type {ScopeRuleRow[]} */ (
		db.prepare("SELECT * FROM scope_rule ORDER BY id").all()
	);
}
