import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";

const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = join(__dirname, "migrations");

/**
 * @typedef {Object} FlowRow
 * @property {number} id
 * @property {number} ts_ms
 * @property {number | null} duration_ms
 * @property {string} source
 * @property {"pending" | "complete" | "aborted" | "error"} state
 * @property {string | null} error
 * @property {"raw" | "reconstructed"} fidelity
 * @property {0 | 1} in_scope
 * @property {string} scheme
 * @property {string} host
 * @property {number} port
 * @property {string} method
 * @property {string} target
 * @property {string | null} http_version
 * @property {number | null} status
 * @property {string | null} req_content_type
 * @property {string | null} res_content_type
 * @property {Buffer} req_head
 * @property {Buffer | null} req_body
 * @property {string | null} req_body_ref
 * @property {number} req_body_len
 * @property {number | null} req_body_seen
 * @property {0 | 1} req_body_truncated
 * @property {Buffer | null} res_head
 * @property {Buffer | null} res_body
 * @property {string | null} res_body_ref
 * @property {number} res_body_len
 * @property {number | null} res_body_seen
 * @property {0 | 1} res_body_truncated
 * @property {string | null} tls_info
 * @property {string} tags
 * @property {string} notes
 * @property {number | null} parent_flow_id
 */

/**
 * @typedef {Object} FlowInput
 * @property {string} source
 * @property {string} scheme
 * @property {string} host
 * @property {number} port
 * @property {string} method
 * @property {string} target - path + query as sent
 * @property {Buffer} reqHead - request/status line + headers + final blank line
 * @property {import("./blobs.js").StoredBody | null} [reqBody] - stored request body form
 * @property {string | null} [httpVersion]
 * @property {string | null} [tlsInfo] - JSON string: protocol, cipher, alpn, sni
 * @property {number} [tsMs] - epoch ms, defaults to now
 * @property {boolean} [inScope]
 * @property {"raw" | "reconstructed"} [fidelity]
 * @property {number | null} [parentFlowId]
 * @property {string} [exchangeId] - stable per-exchange id for hook payloads
 */

/**
 * @typedef {Object} FlowFinish
 * @property {"complete" | "aborted" | "error"} [state] - defaults to "complete"
 * @property {string | null} [error]
 * @property {number | null} [status]
 * @property {number | null} [durationMs]
 * @property {Buffer | null} [resHead] - response head bytes, stored once at finish
 * @property {import("./blobs.js").StoredBody | null} [resBody] - stored response body form
 * @property {string | null} [reqContentType] - Content-Type of the request body
 * @property {string | null} [resContentType] - Content-Type of the response body
 */

/**
 * @typedef {Object} FlowText
 * @property {string} host
 * @property {string} target
 * @property {string | null} [reqHeaders]
 * @property {string | null} [resHeaders]
 * @property {string | null} [reqBody]
 * @property {string | null} [resBody]
 */

/**
 * @typedef {Object} AuditRow
 * @property {number} id
 * @property {number} ts_ms
 * @property {"user" | "agent" | "system"} actor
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
 * @property {number} ts_ms
 * @property {string} host
 * @property {number | null} port
 * @property {string} kind
 * @property {string | null} detail
 * @property {number | null} flow_id
 */

/**
 * @typedef {Object} ScopeRuleRow
 * @property {number} id
 * @property {"include" | "exclude"} kind
 * @property {string} host_regex
 * @property {string | null} path_regex
 * @property {0 | 1} enabled
 * @property {string} note
 */

/**
 * Applies pending migrations from `dir` (files named `NNN_name.sql`), each in
 * one transaction, bumping `user_version` along the way. A database created
 * by an older schema format fails loudly here by design.
 * @param {import("better-sqlite3").Database} db
 * @param {string} [dir]
 */
export function applyMigrations(db, dir = MIGRATIONS_DIR) {
	const applied = db.pragma("user_version", { simple: true });
	const appliedVersion = typeof applied === "number" ? applied : 0;
	const files = readdirSync(dir)
		.filter((f) => /^\d{3}_.+\.sql$/.test(f))
		.sort();
	let previousFile = 0;
	for (const file of files) {
		const version = Number(file.slice(0, 3));
		if (version <= previousFile) {
			throw new Error(`migration versions must increase: ${file}`);
		}
		previousFile = version;
		if (version <= appliedVersion) continue;
		const sql = readFileSync(join(dir, file), "utf8");
		db.transaction(() => {
			db.exec(sql);
			db.pragma(`user_version = ${version}`);
		})();
	}
}

/**
 * Opens (and creates) the project database, sets the per-connection pragmas
 * and applies pending migrations. One database file = one project.
 * @param {string} dbPath - file path or ":memory:"
 * @param {string} [dir] - migrations directory (tests replay a partial set
 *   to build an older schema on purpose)
 * @returns {import("better-sqlite3").Database}
 */
export function openDb(dbPath, dir = MIGRATIONS_DIR) {
	const db = new Database(dbPath);
	db.pragma("journal_mode = WAL");
	db.pragma("foreign_keys = ON");
	db.pragma("busy_timeout = 5000");
	try {
		applyMigrations(db, dir);
	} catch (err) {
		// Two processes opening a fresh database at the same time race on the
		// migration (the loser sees "table project already exists"). If the
		// winner finished in the meantime, the schema is there and the error
		// is harmless.
		const version = db.pragma("user_version", { simple: true });
		const latest = latestMigrationVersion(dir);
		if (typeof version !== "number" || version < latest) throw err;
	}
	return db;
}

/**
 * Highest migration version present in a migrations directory.
 * @param {string} [dir]
 * @returns {number}
 */
function latestMigrationVersion(dir = MIGRATIONS_DIR) {
	const files = readdirSync(dir).filter((f) => /^\d{3}_.+\.sql$/.test(f));
	if (files.length === 0) return 0;
	return Number(files.sort().at(-1)?.slice(0, 3) ?? 0);
}

/** @returns {import("./blobs.js").StoredBody} */
function emptyBody() {
	return { inline: null, ref: null, len: 0, seen: null, truncated: 0 };
}

/**
 * Inserts a flow in its initial `pending` state. Flows are append-only:
 * completion happens exactly once via {@link finishFlow}.
 * @param {import("better-sqlite3").Database} db
 * @param {FlowInput} flow
 * @returns {number} the new flow id
 */
export function createFlow(db, flow) {
	const body = flow.reqBody ?? emptyBody();
	const info = db
		.prepare(
			`INSERT INTO flow (
				 ts_ms, source, scheme, host, port, method, target, http_version, tls_info,
				 req_head, req_body, req_body_ref, req_body_len, req_body_seen, req_body_truncated,
				 in_scope, fidelity, parent_flow_id, exchange_id
			 ) VALUES (
				 @tsMs, @source, @scheme, @host, @port, @method, @target, @httpVersion, @tlsInfo,
				 @reqHead, @reqBody, @reqBodyRef, @reqBodyLen, @reqBodySeen, @reqBodyTruncated,
				 @inScope, @fidelity, @parentFlowId, @exchangeId
			 )`,
		)
		.run({
			tsMs: flow.tsMs ?? Date.now(),
			source: flow.source,
			scheme: flow.scheme,
			host: flow.host,
			port: flow.port,
			method: flow.method,
			target: flow.target,
			httpVersion: flow.httpVersion ?? null,
			tlsInfo: flow.tlsInfo ?? null,
			reqHead: flow.reqHead,
			reqBody: body.inline,
			reqBodyRef: body.ref,
			reqBodyLen: body.len,
			reqBodySeen: body.seen,
			reqBodyTruncated: body.truncated,
			inScope: flow.inScope ? 1 : 0,
			fidelity: flow.fidelity ?? "raw",
			parentFlowId: flow.parentFlowId ?? null,
			exchangeId: flow.exchangeId ?? null,
		});
	return Number(info.lastInsertRowid);
}

/**
 * Terminal transition for a pending flow. Returns false if the flow was
 * already finished — after a terminal state a flow is immutable (enforced
 * by the `flow_wire_record_frozen` trigger as well). `status` and `res_head`
 * only overwrite when provided, so a 101 head recorded mid-tunnel survives
 * the final transition.
 * @param {import("better-sqlite3").Database} db
 * @param {number} id
 * @param {FlowFinish} [patch]
 * @returns {boolean} true when the transition was applied
 */
export function finishFlow(db, id, patch = {}) {
	const body = patch.resBody ?? emptyBody();
	const info = db
		.prepare(
			`UPDATE flow
			 SET state = @state, error = @error, status = COALESCE(@status, status), duration_ms = @durationMs,
			     res_head = COALESCE(@resHead, res_head), res_body = @resBody, res_body_ref = @resBodyRef,
			     res_body_len = @resBodyLen, res_body_seen = @resBodySeen,
			     res_body_truncated = @resBodyTruncated,
			     req_content_type = COALESCE(@reqContentType, req_content_type),
			     res_content_type = COALESCE(@resContentType, res_content_type)
			 WHERE id = @id AND state = 'pending'`,
		)
		.run({
			id,
			state: patch.state ?? "complete",
			error: patch.error ?? null,
			status: patch.status ?? null,
			durationMs: patch.durationMs ?? null,
			resHead: patch.resHead ?? null,
			resBody: body.inline,
			resBodyRef: body.ref,
			resBodyLen: body.len,
			resBodySeen: body.seen,
			resBodyTruncated: body.truncated,
			reqContentType: patch.reqContentType ?? null,
			resContentType: patch.resContentType ?? null,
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
 * Stores the response head and status on a still-pending flow — a 101
 * WebSocket upgrade writes its head here, then the tunnel ends via
 * {@link finishFlow}.
 * @param {import("better-sqlite3").Database} db
 * @param {number} id
 * @param {{ status?: number | null, resHead?: Buffer | null }} patch
 * @returns {boolean} true when applied
 */
export function recordResponseHead(db, id, patch = {}) {
	const info = db
		.prepare(
			"UPDATE flow SET status = @status, res_head = @resHead, res_body_len = 0 WHERE id = @id AND state = 'pending'",
		)
		.run({
			id,
			status: patch.status ?? null,
			resHead: patch.resHead ?? null,
		});
	return info.changes === 1;
}

/**
 * Resolves a flow's body bytes: inline when small, from the blob store when
 * the body was large.
 * @param {import("better-sqlite3").Database} db
 * @param {import("./blobs.js").BlobStore | null} blobStore
 * @param {number} id
 * @param {"req" | "res"} side
 * @returns {Buffer | null}
 */
export function getFlowBody(db, blobStore, id, side) {
	const row = getFlow(db, id);
	if (row === undefined) return null;
	const inline = side === "req" ? row.req_body : row.res_body;
	if (inline !== null) return inline;
	const ref = side === "req" ? row.req_body_ref : row.res_body_ref;
	if (ref === null) return null;
	return blobStore === null ? null : blobStore.read(ref);
}

/**
 * @typedef {Object} ListFlowOptions
 * @property {number} [limit] - defaults to 100
 * @property {number} [offset]
 * @property {string} [source]
 * @property {string} [host]
 * @property {string} [target] - exact path + query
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
	if (opts.target !== undefined) {
		where.push("target = @target");
		params.target = opts.target;
	}
	if (opts.inScope !== undefined) {
		where.push("in_scope = @inScope");
		params.inScope = opts.inScope ? 1 : 0;
	}
	const sql = `SELECT * FROM flow${where.length > 0 ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY ts_ms DESC, id DESC LIMIT @limit OFFSET @offset`;
	return /** @type {FlowRow[]} */ (db.prepare(sql).all(params));
}

/**
 * Writes the decoded, searchable text of a finished flow (truncation is
 * handled by {@link decodeText}). Call once, right after {@link finishFlow}.
 * @param {import("better-sqlite3").Database} db
 * @param {number} flowId
 * @param {FlowText} text
 */
export function recordFlowText(db, flowId, text) {
	try {
		db.prepare(
			`INSERT INTO flow_text (flow_id, host, target, req_headers, res_headers, req_body, res_body)
			 VALUES (@flowId, @host, @target, @reqHeaders, @resHeaders, @reqBody, @resBody)`,
		).run({
			flowId,
			host: text.host,
			target: text.target,
			reqHeaders: text.reqHeaders ?? null,
			resHeaders: text.resHeaders ?? null,
			reqBody: text.reqBody ?? null,
			resBody: text.resBody ?? null,
		});
	} catch (error) {
		// the flow can be deleted while this text row is still queued in the
		// batch writer — the foreign key then fails and there is nothing left
		// to index
		if (
			/** @type {{ code?: string }} */ (error).code !==
			"SQLITE_CONSTRAINT_FOREIGNKEY"
		) {
			throw error;
		}
	}
}

/**
 * Full-text search over finished flows. `query` uses FTS5 syntax; when the
 * raw query is not valid FTS5, it is retried as a quoted phrase so plain
 * user input still works.
 * @param {import("better-sqlite3").Database} db
 * @param {string} query
 * @param {{ limit?: number, offset?: number }} [opts]
 * @returns {FlowRow[]}
 */
export function searchFlows(db, query, opts = {}) {
	const limit = opts.limit ?? 100;
	const offset = opts.offset ?? 0;
	const sql = `SELECT f.* FROM flow AS f
		 JOIN (SELECT rowid, rank FROM flow_fts WHERE flow_fts MATCH @match) AS m
		   ON m.rowid = f.id
		 ORDER BY m.rank LIMIT @limit OFFSET @offset`;
	const run = /** @param {string} match @returns {FlowRow[]} */ (match) =>
		/** @type {FlowRow[]} */ (db.prepare(sql).all({ match, limit, offset }));
	try {
		return run(query);
	} catch (firstError) {
		// strip quotes, then wrap as one phrase — always valid FTS5
		try {
			return run(`"${query.replaceAll('"', " ")}"`);
		} catch {
			throw firstError;
		}
	}
}

/**
 * Updates the editable-after-finish annotations of a flow. Wire columns are
 * frozen by the schema trigger; tags/notes and the scope flag may change
 * here (the scope flag is deliberately editable: "add host to scope" from
 * the UI marks the flow the user acted on).
 * @param {import("better-sqlite3").Database} db
 * @param {number} id
 * @param {{ tags?: string[], notes?: string, inScope?: boolean }} patch
 * @returns {FlowRow | undefined} the updated row, undefined when missing
 */
export function updateFlowAnnotations(db, id, patch) {
	/** @type {string[]} */
	const sets = [];
	/** @type {Record<string, unknown>} */
	const params = { id };
	if (patch.tags !== undefined) {
		sets.push("tags = @tags");
		params.tags = JSON.stringify(patch.tags);
	}
	if (patch.notes !== undefined) {
		sets.push("notes = @notes");
		params.notes = patch.notes;
	}
	if (patch.inScope !== undefined) {
		sets.push("in_scope = @inScope");
		params.inScope = patch.inScope ? 1 : 0;
	}
	if (sets.length === 0) return getFlow(db, id);
	const info = db
		.prepare(`UPDATE flow SET ${sets.join(", ")} WHERE id = @id`)
		.run(params);
	if (info.changes !== 1) return undefined;
	return getFlow(db, id);
}

/**
 * Recent connection-level events (TLS failures, client rejects, tunnels).
 * @param {import("better-sqlite3").Database} db
 * @param {{ limit?: number, offset?: number }} [opts]
 * @returns {ConnEventRow[]}
 */
export function listConnEvents(db, opts = {}) {
	const limit = opts.limit ?? 100;
	const offset = opts.offset ?? 0;
	return /** @type {ConnEventRow[]} */ (
		db
			.prepare(
				"SELECT * FROM conn_event ORDER BY ts_ms DESC, id DESC LIMIT @limit OFFSET @offset",
			)
			.all({ limit, offset })
	);
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {ListFlowOptions} [opts]
 * @returns {number} total rows matching the filters (ignores limit/offset)
 */
export function countFlows(db, opts = {}) {
	/** @type {string[]} */
	const where = [];
	/** @type {Record<string, unknown>} */
	const params = {};
	if (opts.source !== undefined) {
		where.push("source = @source");
		params.source = opts.source;
	}
	if (opts.host !== undefined) {
		where.push("host = @host");
		params.host = opts.host;
	}
	if (opts.target !== undefined) {
		where.push("target = @target");
		params.target = opts.target;
	}
	if (opts.inScope !== undefined) {
		where.push("in_scope = @inScope");
		params.inScope = opts.inScope ? 1 : 0;
	}
	const sql = `SELECT COUNT(*) AS c FROM flow${where.length > 0 ? ` WHERE ${where.join(" AND ")}` : ""}`;
	const row = /** @type {{ c: number }} */ (db.prepare(sql).get(params));
	return row.c;
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {number} id
 * @returns {boolean} true when a rule was deleted
 */
export function deleteScopeRule(db, id) {
	const info = db.prepare("DELETE FROM scope_rule WHERE id = ?").run(id);
	return Number(info.changes) === 1;
}

/**
 * Enables or disables a scope rule without deleting it.
 * @param {import("better-sqlite3").Database} db
 * @param {number} id
 * @param {boolean} enabled
 * @returns {boolean} true when a rule was updated
 */
export function setScopeRuleEnabled(db, id, enabled) {
	const info = db
		.prepare("UPDATE scope_rule SET enabled = ? WHERE id = ?")
		.run(enabled ? 1 : 0, id);
	return Number(info.changes) === 1;
}

/**
 * @typedef {Object} RuleRow
 * @property {number} id
 * @property {"request" | "response" | "header" | "body"} target
 * @property {string} regex
 * @property {string} replacement
 * @property {number} order_index
 * @property {0 | 1} enabled
 */

/**
 * Lists Match & Replace rules in application order.
 * @param {import("better-sqlite3").Database} db
 * @returns {RuleRow[]}
 */
export function listRules(db) {
	return /** @type {RuleRow[]} */ (
		db.prepare("SELECT * FROM rule ORDER BY order_index, id").all()
	);
}

/**
 * @typedef {Object} RuleInput
 * @property {"request" | "response" | "header" | "body"} target
 * @property {string} regex
 * @property {string} [replacement]
 * @property {number} [orderIndex] - defaults to max+1
 * @property {boolean} [enabled]
 */

/**
 * @param {import("better-sqlite3").Database} db
 * @param {RuleInput} rule
 * @returns {number} the new rule id
 */
export function addRule(db, rule) {
	const orderIndex =
		rule.orderIndex ??
		Number(
			/** @type {{ m: number }} */ (
				db.prepare("SELECT COALESCE(MAX(order_index), 0) AS m FROM rule").get()
			).m,
		) + 1;
	const info = db
		.prepare(
			"INSERT INTO rule (target, regex, replacement, order_index, enabled) VALUES (@target, @regex, @replacement, @orderIndex, @enabled)",
		)
		.run({
			target: rule.target,
			regex: rule.regex,
			replacement: rule.replacement ?? "",
			orderIndex,
			enabled: rule.enabled === false ? 0 : 1,
		});
	return Number(info.lastInsertRowid);
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {number} id
 * @param {boolean} enabled
 * @returns {boolean} true when a rule was updated
 */
export function setRuleEnabled(db, id, enabled) {
	const info = db
		.prepare("UPDATE rule SET enabled = ? WHERE id = ?")
		.run(enabled ? 1 : 0, id);
	return Number(info.changes) === 1;
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {number} id
 * @returns {boolean} true when a rule was deleted
 */
export function deleteRule(db, id) {
	const info = db.prepare("DELETE FROM rule WHERE id = ?").run(id);
	return Number(info.changes) === 1;
}

/**
 * Deletes flows and their indexed text. Must run inside the caller's
 * transaction (the BatchWriter provides one) so the FTS index is always
 * consistent. Blob files are content-addressed orphans after deletion;
 * collecting them is a later GC concern.
 * @param {import("better-sqlite3").Database} db
 * @param {number[]} ids
 * @returns {number} number of flows deleted
 */
export function deleteFlows(db, ids) {
	if (ids.length === 0) return 0;
	const placeholders = ids.map(() => "?").join(",");
	db.prepare(`DELETE FROM flow_text WHERE flow_id IN (${placeholders})`).run(
		...ids,
	);
	const info = db
		.prepare(`DELETE FROM flow WHERE id IN (${placeholders})`)
		.run(...ids);
	return Number(info.changes);
}

/**
 * Deletes every flow (history clear). Same semantics as {@link deleteFlows}
 * but without the id-list limit — a large project has more flows than the
 * 10 000 parameter cap a bulk delete can carry.
 * @param {import("better-sqlite3").Database} db
 * @returns {number} number of flows deleted
 */
export function clearFlows(db) {
	db.prepare("DELETE FROM flow_text").run();
	const info = db.prepare("DELETE FROM flow").run();
	return Number(info.changes);
}

/**
 * @typedef {Object} AuditEntry
 * @property {"user" | "agent" | "system"} actor
 * @property {string} action
 * @property {string} [params] - JSON string, defaults "{}"
 * @property {string} [resultSummary]
 * @property {string} [approvedBy]
 * @property {string} [confirmedHash]
 * @property {number | null} [flowId]
 * @property {number} [tsMs]
 */

/**
 * @param {import("better-sqlite3").Database} db
 * @param {AuditEntry} entry
 * @returns {number} the new audit_log id
 */
export function addAuditEntry(db, entry) {
	const info = db
		.prepare(
			`INSERT INTO audit_log (ts_ms, actor, action, params, result_summary, approved_by, confirmed_hash, flow_id)
			 VALUES (@tsMs, @actor, @action, @params, @resultSummary, @approvedBy, @confirmedHash, @flowId)`,
		)
		.run({
			tsMs: entry.tsMs ?? Date.now(),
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
			.prepare("SELECT * FROM audit_log ORDER BY ts_ms DESC, id DESC LIMIT ?")
			.all(limit)
	);
}

/**
 * @typedef {Object} ConnEvent
 * @property {string} host
 * @property {number | null} [port]
 * @property {string} kind - tls_handshake_fail / client_reject / ws_upgrade / passthrough / timeout
 * @property {string | null} [detail]
 * @property {number | null} [flowId]
 * @property {number} [tsMs]
 */

/**
 * @param {import("better-sqlite3").Database} db
 * @param {ConnEvent} event
 * @returns {number} the new conn_event id
 */
export function addConnEvent(db, event) {
	const info = db
		.prepare(
			"INSERT INTO conn_event (ts_ms, host, port, kind, detail, flow_id) VALUES (@tsMs, @host, @port, @kind, @detail, @flowId)",
		)
		.run({
			tsMs: event.tsMs ?? Date.now(),
			host: event.host,
			port: event.port ?? null,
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
 * @property {string | null} [pathRegex] - null = any path
 * @property {boolean} [enabled]
 * @property {string} [note]
 */

/**
 * @param {import("better-sqlite3").Database} db
 * @param {ScopeRuleInput} rule
 * @returns {number} the new scope_rule id
 */
export function addScopeRule(db, rule) {
	const info = db
		.prepare(
			"INSERT INTO scope_rule (kind, host_regex, path_regex, enabled, note) VALUES (@kind, @hostRegex, @pathRegex, @enabled, @note)",
		)
		.run({
			kind: rule.kind,
			hostRegex: rule.hostRegex,
			pathRegex: rule.pathRegex ?? null,
			enabled: rule.enabled === false ? 0 : 1,
			note: rule.note ?? "",
		});
	return Number(info.lastInsertRowid);
}

/**
 * @typedef {Object} BrowserEventRow
 * @property {number} id
 * @property {number} ts_ms
 * @property {"correlation" | "nav_blocked"} kind
 * @property {number | null} flow_id
 * @property {string | null} tab_id
 * @property {string | null} frame_id
 * @property {string | null} initiator
 * @property {string | null} resource_type
 * @property {string | null} request_id
 * @property {string | null} url
 * @property {number} confidence
 */

/**
 * @typedef {Object} BrowserEventInput
 * @property {"correlation" | "nav_blocked"} kind
 * @property {number | null} [flowId]
 * @property {string | null} [tabId]
 * @property {string | null} [frameId]
 * @property {string | null} [initiator] - JSON string of the CDP initiator
 * @property {string | null} [resourceType]
 * @property {string | null} [requestId]
 * @property {string | null} [url]
 * @property {number} confidence
 * @property {number} [tsMs] - epoch ms, defaults to now
 */

/**
 * Appends a browser-side event (flow↔tab correlation, blocked
 * navigation). Recorded by the M7 CDP session, never mutated.
 * @param {import("better-sqlite3").Database} db
 * @param {BrowserEventInput} event
 * @returns {number} the new browser_event id
 */
export function recordBrowserEvent(db, event) {
	const info = db
		.prepare(
			`INSERT INTO browser_event (
				 kind, flow_id, tab_id, frame_id, initiator, resource_type,
				 request_id, url, confidence, ts_ms
			 ) VALUES (
				 @kind, @flowId, @tabId, @frameId, @initiator, @resourceType,
				 @requestId, @url, @confidence, @tsMs
			 )`,
		)
		.run({
			kind: event.kind,
			flowId: event.flowId ?? null,
			tabId: event.tabId ?? null,
			frameId: event.frameId ?? null,
			initiator: event.initiator ?? null,
			resourceType: event.resourceType ?? null,
			requestId: event.requestId ?? null,
			url: event.url ?? null,
			confidence: event.confidence,
			tsMs: event.tsMs ?? Date.now(),
		});
	return Number(info.lastInsertRowid);
}

/**
 * Recent browser events, newest first; optionally only those attached
 * to one flow.
 * @param {import("better-sqlite3").Database} db
 * @param {{ limit?: number, flowId?: number }} [opts]
 * @returns {BrowserEventRow[]}
 */
export function listBrowserEvents(db, opts = {}) {
	const limit = opts.limit ?? 100;
	const where = opts.flowId !== undefined ? "WHERE flow_id = @flowId" : "";
	return /** @type {BrowserEventRow[]} */ (
		db
			.prepare(
				`SELECT * FROM browser_event ${where} ORDER BY ts_ms DESC, id DESC LIMIT @limit`,
			)
			.all({ limit, flowId: opts.flowId ?? null })
	);
}

/**
 * @typedef {Object} WsMessageRow
 * @property {number} id
 * @property {number} flow_id
 * @property {"client_to_server" | "server_to_client"} direction
 * @property {number} opcode
 * @property {Buffer | null} payload
 * @property {number} size
 * @property {string | null} note
 * @property {number} ts_ms
 */

/**
 * @typedef {Object} WsMessageInput
 * @property {number} flowId
 * @property {"client_to_server" | "server_to_client"} direction
 * @property {number} opcode
 * @property {Buffer | null} [payload]
 * @property {number} [size]
 * @property {string | null} [note]
 * @property {number} [tsMs]
 */

/**
 * Records one WebSocket message of an upgraded flow. Like `recordFlowText`,
 * a message whose flow was deleted while it sat in the batch writer's queue
 * is dropped instead of failing the write — there is nothing left to attach
 * it to.
 * @param {import("better-sqlite3").Database} db
 * @param {WsMessageInput} message
 * @returns {number} the new ws_message id, or 0 when the flow is gone
 */
export function addWsMessage(db, message) {
	try {
		const info = db
			.prepare(
				`INSERT INTO ws_message (flow_id, direction, opcode, payload, size, note, ts_ms)
				 VALUES (@flowId, @direction, @opcode, @payload, @size, @note, @tsMs)`,
			)
			.run({
				flowId: message.flowId,
				direction: message.direction,
				opcode: message.opcode,
				payload: message.payload ?? null,
				size: message.size ?? message.payload?.length ?? 0,
				note: message.note ?? null,
				tsMs: message.tsMs ?? Date.now(),
			});
		return Number(info.lastInsertRowid);
	} catch (error) {
		if (
			/** @type {{ code?: string }} */ (error).code !==
			"SQLITE_CONSTRAINT_FOREIGNKEY"
		) {
			throw error;
		}
		return 0;
	}
}

/**
 * The messages of one upgraded flow, in wire order.
 * @param {import("better-sqlite3").Database} db
 * @param {number} flowId
 * @param {{ limit?: number, offset?: number }} [opts]
 * @returns {WsMessageRow[]}
 */
export function listWsMessages(db, flowId, opts = {}) {
	return /** @type {WsMessageRow[]} */ (
		db
			.prepare(
				`SELECT * FROM ws_message WHERE flow_id = @flowId
				 ORDER BY id LIMIT @limit OFFSET @offset`,
			)
			.all({
				flowId,
				limit: opts.limit ?? 1000,
				offset: opts.offset ?? 0,
			})
	);
}

/**
 * How many messages an upgraded flow carries — the History list uses it to
 * mark the flow without loading every payload.
 * @param {import("better-sqlite3").Database} db
 * @param {number} flowId
 * @returns {number}
 */
export function countWsMessages(db, flowId) {
	const row = /** @type {{ n: number }} */ (
		db
			.prepare("SELECT COUNT(*) AS n FROM ws_message WHERE flow_id = ?")
			.get(flowId)
	);
	return row.n;
}

/**
 * @typedef {Object} FlowTrailerRow
 * @property {number} id
 * @property {number} flow_id
 * @property {"request" | "response"} direction
 * @property {string} name
 * @property {string} value
 * @property {number} ts_ms
 */

/**
 * Records the trailer header block of one side of an exchange (HTTP/2
 * stage 2, ADR-19). Like `addWsMessage`, a block whose flow was deleted
 * while it sat in the batch writer's queue is dropped instead of failing
 * the write — there is nothing left to attach it to.
 * @param {import("better-sqlite3").Database} db
 * @param {number} flowId
 * @param {"request" | "response"} direction
 * @param {Record<string, string | string[]>} trailers - as received from the wire
 * @param {number} [tsMs]
 * @returns {number} how many rows were written, 0 when the flow is gone
 */
export function addFlowTrailers(db, flowId, direction, trailers, tsMs) {
	const entries = Object.entries(trailers);
	if (entries.length === 0) return 0;
	const ts = tsMs ?? Date.now();
	try {
		const insert = db.prepare(
			`INSERT INTO flow_trailer (flow_id, direction, name, value, ts_ms)
			 VALUES (?, ?, ?, ?, ?)`,
		);
		const write = db.transaction(() => {
			let written = 0;
			for (const [name, value] of entries) {
				const values = Array.isArray(value) ? value : [value];
				for (const item of values) {
					insert.run(flowId, direction, name, String(item), ts);
					written += 1;
				}
			}
			return written;
		});
		return write();
	} catch (error) {
		if (
			/** @type {{ code?: string }} */ (error).code !==
			"SQLITE_CONSTRAINT_FOREIGNKEY"
		) {
			throw error;
		}
		return 0;
	}
}

/**
 * The trailers of one flow, request side first, in wire order.
 * @param {import("better-sqlite3").Database} db
 * @param {number} flowId
 * @returns {FlowTrailerRow[]}
 */
export function listFlowTrailers(db, flowId) {
	return /** @type {FlowTrailerRow[]} */ (
		db
			.prepare(
				`SELECT * FROM flow_trailer WHERE flow_id = ?
				 ORDER BY id`,
			)
			.all(flowId)
	);
}

/**
 * How many trailer rows a flow carries — the flow detail uses it to mark
 * the flow without loading every row.
 * @param {import("better-sqlite3").Database} db
 * @param {number} flowId
 * @returns {number}
 */
export function countFlowTrailers(db, flowId) {
	const row = /** @type {{ n: number }} */ (
		db
			.prepare("SELECT COUNT(*) AS n FROM flow_trailer WHERE flow_id = ?")
			.get(flowId)
	);
	return row.n;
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

/**
 * @typedef {Object} IntruderJobRow
 * @property {number} id
 * @property {number} ts_ms
 * @property {"running" | "paused" | "done" | "cancelled" | "error"} state
 * @property {"sniper" | "pitchfork" | "clusterbomb"} mode
 * @property {"http" | "https"} scheme
 * @property {string} host
 * @property {number} port
 * @property {string} method
 * @property {string} target
 * @property {string} template_b64
 * @property {number} positions
 * @property {number} payload_count
 * @property {string} config
 * @property {string} processors
 * @property {string} payloads
 * @property {string} match_pattern
 * @property {number} total
 * @property {number} completed
 * @property {number} matched
 * @property {number | null} baseline_status
 * @property {number | null} baseline_len
 * @property {string | null} error
 */

/**
 * @typedef {Object} IntruderResultRow
 * @property {number} id
 * @property {number} job_id
 * @property {number} seq
 * @property {number} position
 * @property {string} payload
 * @property {number | null} flow_id
 * @property {number | null} status
 * @property {number} res_len
 * @property {number | null} diff
 * @property {0 | 1} matched
 * @property {string | null} extracted
 * @property {string | null} error
 * @property {number} ts_ms
 */

/**
 * @typedef {Object} IntruderJobInput
 * @property {"running" | "paused" | "done" | "cancelled" | "error"} state
 * @property {"sniper" | "pitchfork" | "clusterbomb"} mode
 * @property {"http" | "https"} scheme
 * @property {string} host
 * @property {number} port
 * @property {string} method
 * @property {string} target
 * @property {string} templateB64
 * @property {number} positions
 * @property {number} payloadCount
 * @property {Record<string, unknown>} config
 * @property {Record<string, unknown>} processors
 * @property {unknown[]} payloads
 * @property {string} [matchPattern]
 * @property {number} total
 * @property {number} [tsMs]
 */

/**
 * Inserts an Intruder job. Jobs are append-only in spirit: the row is
 * created in the `running` state and only the progress columns change.
 * @param {import("better-sqlite3").Database} db
 * @param {IntruderJobInput} job
 * @returns {number} the new job id
 */
export function createIntruderJob(db, job) {
	const info = db
		.prepare(
			`INSERT INTO intruder_job (
				 ts_ms, state, mode, scheme, host, port, method, target,
				 template_b64, positions, payload_count, config, processors,
				 payloads, match_pattern, total, completed, matched
			 ) VALUES (
				 @tsMs, @state, @mode, @scheme, @host, @port, @method, @target,
				 @templateB64, @positions, @payloadCount, @config, @processors,
				 @payloads, @matchPattern, @total, 0, 0
			 )`,
		)
		.run({
			tsMs: job.tsMs ?? Date.now(),
			state: job.state,
			mode: job.mode,
			scheme: job.scheme,
			host: job.host,
			port: job.port,
			method: job.method,
			target: job.target,
			templateB64: job.templateB64,
			positions: job.positions,
			payloadCount: job.payloadCount,
			config: JSON.stringify(job.config),
			processors: JSON.stringify(job.processors),
			payloads: JSON.stringify(job.payloads),
			matchPattern: job.matchPattern ?? "",
			total: job.total,
		});
	return Number(info.lastInsertRowid);
}

/**
 * Updates the mutable columns of an Intruder job (state, progress, error).
 * @param {import("better-sqlite3").Database} db
 * @param {number} id
 * @param {{
 *   state?: "running" | "paused" | "done" | "cancelled" | "error",
 *   completed?: number,
 *   matched?: number,
 *   baselineStatus?: number | null,
 *   baselineLen?: number | null,
 *   error?: string | null,
 * }} patch
 * @returns {boolean} true when a row was updated
 */
export function updateIntruderJob(db, id, patch) {
	/** @type {string[]} */
	const sets = [];
	/** @type {Record<string, unknown>} */
	const params = { id };
	if (patch.state !== undefined) {
		sets.push("state = @state");
		params.state = patch.state;
	}
	if (patch.completed !== undefined) {
		sets.push("completed = @completed");
		params.completed = patch.completed;
	}
	if (patch.matched !== undefined) {
		sets.push("matched = @matched");
		params.matched = patch.matched;
	}
	if (patch.baselineStatus !== undefined) {
		sets.push("baseline_status = @baselineStatus");
		params.baselineStatus = patch.baselineStatus;
	}
	if (patch.baselineLen !== undefined) {
		sets.push("baseline_len = @baselineLen");
		params.baselineLen = patch.baselineLen;
	}
	if (patch.error !== undefined) {
		sets.push("error = @error");
		params.error = patch.error;
	}
	if (sets.length === 0) return false;
	const info = db
		.prepare(`UPDATE intruder_job SET ${sets.join(", ")} WHERE id = @id`)
		.run(params);
	return info.changes === 1;
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {number} id
 * @returns {IntruderJobRow | undefined}
 */
export function getIntruderJob(db, id) {
	return /** @type {IntruderJobRow | undefined} */ (
		db.prepare("SELECT * FROM intruder_job WHERE id = ?").get(id)
	);
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {{ limit?: number, offset?: number }} [opts]
 * @returns {IntruderJobRow[]}
 */
export function listIntruderJobs(db, opts = {}) {
	const limit = opts.limit ?? 50;
	const offset = opts.offset ?? 0;
	return /** @type {IntruderJobRow[]} */ (
		db
			.prepare(
				"SELECT * FROM intruder_job ORDER BY ts_ms DESC, id DESC LIMIT @limit OFFSET @offset",
			)
			.all({ limit, offset })
	);
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {{
 *   jobId: number,
 *   seq: number,
 *   position: number,
 *   payload: string,
 *   flowId?: number | null,
 *   status?: number | null,
 *   resLen?: number,
 *   diff?: number | null,
 *   matched?: boolean,
 *   extracted?: string | null,
 *   error?: string | null,
 *   tsMs?: number,
 * }} result
 * @returns {number} the new result id
 */
export function addIntruderResult(db, result) {
	const info = db
		.prepare(
			`INSERT INTO intruder_result (
				 job_id, seq, position, payload, flow_id, status, res_len,
				 diff, matched, extracted, error, ts_ms
			 ) VALUES (
				 @jobId, @seq, @position, @payload, @flowId, @status, @resLen,
				 @diff, @matched, @extracted, @error, @tsMs
			 )`,
		)
		.run({
			jobId: result.jobId,
			seq: result.seq,
			position: result.position,
			payload: result.payload,
			flowId: result.flowId ?? null,
			status: result.status ?? null,
			resLen: result.resLen ?? 0,
			diff: result.diff ?? null,
			matched: result.matched === true ? 1 : 0,
			extracted: result.extracted ?? null,
			error: result.error ?? null,
			tsMs: result.tsMs ?? Date.now(),
		});
	return Number(info.lastInsertRowid);
}

/** Sortable result columns — the whitelist keeps the ORDER BY injection-free. */
const INTRUDER_RESULT_SORT_COLUMNS = new Set([
	"seq",
	"position",
	"payload",
	"status",
	"res_len",
	"diff",
	"matched",
	"ts_ms",
]);

/**
 * Lists the results of one job. `sort` is restricted to a whitelist of
 * column names; `order` is restricted to asc/desc.
 * @param {import("better-sqlite3").Database} db
 * @param {number} jobId
 * @param {{
 *   limit?: number,
 *   offset?: number,
 *   sort?: string,
 *   order?: "asc" | "desc",
 *   matchedOnly?: boolean,
 * }} [opts]
 * @returns {IntruderResultRow[]}
 */
export function listIntruderResults(db, jobId, opts = {}) {
	const limit = opts.limit ?? 100;
	const offset = opts.offset ?? 0;
	const sort = INTRUDER_RESULT_SORT_COLUMNS.has(opts.sort ?? "")
		? /** @type {string} */ (opts.sort)
		: "seq";
	const order = opts.order === "desc" ? "DESC" : "ASC";
	const where =
		opts.matchedOnly === true
			? "WHERE job_id = @jobId AND matched = 1"
			: "WHERE job_id = @jobId";
	return /** @type {IntruderResultRow[]} */ (
		db
			.prepare(
				`SELECT * FROM intruder_result ${where} ORDER BY ${sort} ${order}, id ASC LIMIT @limit OFFSET @offset`,
			)
			.all({ jobId, limit, offset })
	);
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {number} jobId
 * @returns {number} total result rows for the job (ignores limit/offset)
 */
export function countIntruderResults(db, jobId) {
	const row = /** @type {{ c: number }} */ (
		db
			.prepare("SELECT COUNT(*) AS c FROM intruder_result WHERE job_id = ?")
			.get(jobId)
	);
	return row.c;
}

/**
 * Fills in the `diff` column of a job's results once the baseline body
 * length is known. Results recorded before the baseline existed get their
 * delta backfilled.
 * @param {import("better-sqlite3").Database} db
 * @param {number} jobId
 * @param {number} baselineLen
 * @returns {number} rows updated
 */
export function fillIntruderDiffs(db, jobId, baselineLen) {
	const info = db
		.prepare(
			"UPDATE intruder_result SET diff = res_len - @baselineLen WHERE job_id = @jobId AND diff IS NULL",
		)
		.run({ jobId, baselineLen });
	return Number(info.changes);
}

/**
 * Deletes a job and its results (cascade). The flows it produced stay in
 * History — deleting them is the user's call, like any other flow.
 * @param {import("better-sqlite3").Database} db
 * @param {number} id
 * @returns {boolean} true when a job was deleted
 */
export function deleteIntruderJob(db, id) {
	const info = db.prepare("DELETE FROM intruder_job WHERE id = ?").run(id);
	return Number(info.changes) === 1;
}

/**
 * @typedef {Object} MacroRow
 * @property {number} id
 * @property {number} ts_ms
 * @property {string} name
 * @property {string} request_b64
 * @property {string} extractions - JSON array of { name, pattern }
 * @property {string} tokens - JSON object of the last run's output
 * @property {number | null} last_run_ms
 * @property {number | null} last_status
 * @property {string | null} last_error
 * @property {string} notes
 */

/**
 * @typedef {Object} MacroInput
 * @property {string} name
 * @property {string} requestB64
 * @property {Array<{ name: string, pattern: string }>} [extractions]
 * @property {string} [notes]
 * @property {number} [tsMs]
 */

/**
 * Inserts a macro (M10).
 * @param {import("better-sqlite3").Database} db
 * @param {MacroInput} macro
 * @returns {number} the new macro id
 */
export function createMacro(db, macro) {
	const info = db
		.prepare(
			`INSERT INTO macro (ts_ms, name, request_b64, extractions, tokens, notes)
			 VALUES (@tsMs, @name, @requestB64, @extractions, '{}', @notes)`,
		)
		.run({
			tsMs: macro.tsMs ?? Date.now(),
			name: macro.name,
			requestB64: macro.requestB64,
			extractions: JSON.stringify(macro.extractions ?? []),
			notes: macro.notes ?? "",
		});
	return Number(info.lastInsertRowid);
}

/**
 * Updates the mutable columns of a macro. The request bytes and the
 * extraction rules may change; the token map is refreshed on every run.
 * @param {import("better-sqlite3").Database} db
 * @param {number} id
 * @param {{
 *   name?: string,
 *   requestB64?: string,
 *   extractions?: Array<{ name: string, pattern: string }>,
 *   tokens?: Record<string, string>,
 *   lastRunMs?: number | null,
 *   lastStatus?: number | null,
 *   lastError?: string | null,
 *   notes?: string,
 * }} patch
 * @returns {boolean} true when a row was updated
 */
export function updateMacro(db, id, patch) {
	/** @type {string[]} */
	const sets = [];
	/** @type {Record<string, unknown>} */
	const params = { id };
	if (patch.name !== undefined) {
		sets.push("name = @name");
		params.name = patch.name;
	}
	if (patch.requestB64 !== undefined) {
		sets.push("request_b64 = @requestB64");
		params.requestB64 = patch.requestB64;
	}
	if (patch.extractions !== undefined) {
		sets.push("extractions = @extractions");
		params.extractions = JSON.stringify(patch.extractions);
	}
	if (patch.tokens !== undefined) {
		sets.push("tokens = @tokens");
		params.tokens = JSON.stringify(patch.tokens);
	}
	if (patch.lastRunMs !== undefined) {
		sets.push("last_run_ms = @lastRunMs");
		params.lastRunMs = patch.lastRunMs;
	}
	if (patch.lastStatus !== undefined) {
		sets.push("last_status = @lastStatus");
		params.lastStatus = patch.lastStatus;
	}
	if (patch.lastError !== undefined) {
		sets.push("last_error = @lastError");
		params.lastError = patch.lastError;
	}
	if (patch.notes !== undefined) {
		sets.push("notes = @notes");
		params.notes = patch.notes;
	}
	if (sets.length === 0) return false;
	const info = db
		.prepare(`UPDATE macro SET ${sets.join(", ")} WHERE id = @id`)
		.run(params);
	return info.changes === 1;
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {number} id
 * @returns {MacroRow | undefined}
 */
export function getMacro(db, id) {
	return /** @type {MacroRow | undefined} */ (
		db.prepare("SELECT * FROM macro WHERE id = ?").get(id)
	);
}

/**
 * @param {import("better-sqlite3").Database} db
 * @returns {MacroRow[]}
 */
export function listMacros(db) {
	return /** @type {MacroRow[]} */ (
		db.prepare("SELECT * FROM macro ORDER BY ts_ms DESC, id DESC").all()
	);
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {number} id
 * @returns {boolean} true when a macro was deleted
 */
export function deleteMacro(db, id) {
	const info = db.prepare("DELETE FROM macro WHERE id = ?").run(id);
	return Number(info.changes) === 1;
}

/**
 * @typedef {Object} SitemapRow
 * @property {string} scheme
 * @property {string} host
 * @property {number} port
 * @property {string} method
 * @property {string} target
 * @property {number} count
 * @property {number} last_ts
 * @property {string | null} statuses - comma-separated distinct status codes
 */

/**
 * Aggregates the flows into sitemap rows: one row per
 * (scheme, host, port, method, target). The tree itself is built in
 * `engine/tools/sitemap.js` — the SQL only groups.
 * @param {import("better-sqlite3").Database} db
 * @param {{ host?: string, inScope?: boolean }} [opts]
 * @returns {SitemapRow[]}
 */
export function listSitemapRows(db, opts = {}) {
	/** @type {string[]} */
	const where = [];
	/** @type {Record<string, unknown>} */
	const params = {};
	if (opts.host !== undefined) {
		where.push("host = @host");
		params.host = opts.host;
	}
	if (opts.inScope !== undefined) {
		where.push("in_scope = @inScope");
		params.inScope = opts.inScope ? 1 : 0;
	}
	const sql = `SELECT scheme, host, port, method, target,
			COUNT(*) AS count, MAX(ts_ms) AS last_ts,
			GROUP_CONCAT(DISTINCT status) AS statuses
		FROM flow${where.length > 0 ? ` WHERE ${where.join(" AND ")}` : ""}
		GROUP BY scheme, host, port, method, target
		ORDER BY host, port, target, method`;
	return /** @type {SitemapRow[]} */ (db.prepare(sql).all(params));
}

/**
 * @typedef {Object} PassiveFindingInput
 * @property {string} id - check id
 * @property {"low" | "medium" | "high"} severity
 * @property {string} title
 * @property {string} detail
 */

/**
 * Replaces the passive findings of one flow with the given list. Scans are
 * idempotent: rescanning the same response yields the same rows.
 * @param {import("better-sqlite3").Database} db
 * @param {number} flowId
 * @param {PassiveFindingInput[]} findings
 * @returns {number} number of stored findings
 */
export function savePassiveFindings(db, flowId, findings) {
	const replace = db.transaction(
		/**
		 * @param {number} flowId
		 * @param {PassiveFindingInput[]} findings
		 */
		(flowId, findings) => {
			db.prepare("DELETE FROM passive_finding WHERE flow_id = @flowId").run({
				flowId,
			});
			const insert = db.prepare(
				`INSERT INTO passive_finding (flow_id, ts_ms, check_id, severity, title, detail)
				 VALUES (@flowId, @tsMs, @checkId, @severity, @title, @detail)`,
			);
			const tsMs = Date.now();
			for (const f of findings) {
				insert.run({
					flowId,
					tsMs,
					checkId: f.id,
					severity: f.severity,
					title: f.title,
					detail: f.detail,
				});
			}
		},
	);
	replace(flowId, findings);
	return findings.length;
}

/**
 * @typedef {Object} PassiveFindingRow
 * @property {number} id
 * @property {number} flow_id
 * @property {number} ts_ms
 * @property {string} check_id
 * @property {"low" | "medium" | "high"} severity
 * @property {string} title
 * @property {string} detail
 * @property {string} [host]
 * @property {string} [target]
 */

/**
 * @typedef {Object} ListPassiveOptions
 * @property {number} [limit] - defaults to 200
 * @property {number} [offset]
 * @property {string} [checkId]
 * @property {"low" | "medium" | "high"} [severity]
 */

/**
 * @param {import("better-sqlite3").Database} db
 * @param {ListPassiveOptions} [opts]
 * @returns {PassiveFindingRow[]}
 */
export function listPassiveFindings(db, opts = {}) {
	const limit = opts.limit ?? 200;
	const offset = opts.offset ?? 0;
	/** @type {string[]} */
	const where = [];
	/** @type {Record<string, unknown>} */
	const params = { limit, offset };
	if (opts.checkId !== undefined) {
		where.push("f.check_id = @checkId");
		params.checkId = opts.checkId;
	}
	if (opts.severity !== undefined) {
		where.push("f.severity = @severity");
		params.severity = opts.severity;
	}
	const sql = `SELECT f.*, fl.host, fl.target
		FROM passive_finding f JOIN flow fl ON fl.id = f.flow_id
		${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
		ORDER BY CASE f.severity WHEN 'high' THEN 3 WHEN 'medium' THEN 2 ELSE 1 END DESC,
			f.ts_ms DESC, f.id DESC
		LIMIT @limit OFFSET @offset`;
	return /** @type {PassiveFindingRow[]} */ (db.prepare(sql).all(params));
}

/**
 * @typedef {Object} HookRow
 * @property {number} id
 * @property {number} created_ms
 * @property {string} name
 * @property {"on_request" | "on_response"} event
 * @property {string} url
 * @property {0 | 1} include_body
 * @property {0 | 1} redact_secrets
 * @property {number} max_bytes
 * @property {number} timeout_ms
 * @property {0 | 1} enabled
 */

/**
 * @typedef {Object} HookInput
 * @property {string} name
 * @property {"on_request" | "on_response"} event
 * @property {string} url
 * @property {boolean} [includeBody]
 * @property {boolean} [redactSecrets]
 * @property {number} [maxBytes]
 * @property {number} [timeoutMs]
 * @property {boolean} [enabled]
 */

/**
 * @param {import("better-sqlite3").Database} db
 * @returns {HookRow[]}
 */
export function listHooks(db) {
	return /** @type {HookRow[]} */ (
		db.prepare("SELECT * FROM hook ORDER BY id").all()
	);
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {HookInput} hook
 * @returns {HookRow}
 */
export function addHook(db, hook) {
	const info = db
		.prepare(
			`INSERT INTO hook (created_ms, name, event, url, include_body, redact_secrets, max_bytes, timeout_ms, enabled)
			 VALUES (@createdMs, @name, @event, @url, @includeBody, @redactSecrets, @maxBytes, @timeoutMs, @enabled)`,
		)
		.run({
			createdMs: Date.now(),
			name: hook.name,
			event: hook.event,
			url: hook.url,
			includeBody: hook.includeBody ? 1 : 0,
			redactSecrets: hook.redactSecrets === false ? 0 : 1,
			maxBytes: hook.maxBytes ?? 65536,
			timeoutMs: hook.timeoutMs ?? 3000,
			enabled: hook.enabled === false ? 0 : 1,
		});
	const row = db
		.prepare("SELECT * FROM hook WHERE id = ?")
		.get(Number(info.lastInsertRowid));
	return /** @type {HookRow} */ (row);
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {number} id
 * @param {Partial<HookInput>} patch
 * @returns {HookRow | undefined}
 */
export function updateHook(db, id, patch) {
	const current = /** @type {HookRow | undefined} */ (
		db.prepare("SELECT * FROM hook WHERE id = ?").get(id)
	);
	if (current === undefined) return undefined;
	const merged = {
		name: patch.name ?? current.name,
		event: patch.event ?? current.event,
		url: patch.url ?? current.url,
		includeBody:
			patch.includeBody === undefined
				? current.include_body === 1
				: patch.includeBody,
		redactSecrets:
			patch.redactSecrets === undefined
				? current.redact_secrets === 1
				: patch.redactSecrets,
		maxBytes: patch.maxBytes ?? current.max_bytes,
		timeoutMs: patch.timeoutMs ?? current.timeout_ms,
		enabled:
			patch.enabled === undefined ? current.enabled === 1 : patch.enabled,
	};
	db.prepare(
		`UPDATE hook SET name = @name, event = @event, url = @url, include_body = @includeBody,
			redact_secrets = @redactSecrets, max_bytes = @maxBytes, timeout_ms = @timeoutMs, enabled = @enabled
		 WHERE id = @id`,
	).run({
		id,
		name: merged.name,
		event: merged.event,
		url: merged.url,
		includeBody: merged.includeBody ? 1 : 0,
		redactSecrets: merged.redactSecrets ? 1 : 0,
		maxBytes: merged.maxBytes,
		timeoutMs: merged.timeoutMs,
		enabled: merged.enabled ? 1 : 0,
	});
	const row = db.prepare("SELECT * FROM hook WHERE id = ?").get(id);
	return /** @type {HookRow | undefined} */ (row);
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {number} id
 * @returns {boolean} true when a row was deleted
 */
export function deleteHook(db, id) {
	const info = db.prepare("DELETE FROM hook WHERE id = ?").run(id);
	return info.changes > 0;
}

/**
 * @typedef {Object} ChatSessionRow
 * @property {number} id
 * @property {number} created_ms
 * @property {string} title
 * @property {"readonly" | "write"} mode - M11: write mode unlocks send_request
 * @property {number} write_used - approved sends against the write budget
 * @property {number} write_limit - max approved sends per session
 */

/**
 * @typedef {Object} ChatMessageRow
 * @property {number} id
 * @property {number} session_id
 * @property {number} ts_ms
 * @property {"user" | "assistant"} role
 * @property {string} content
 * @property {string | null} tool_calls - JSON array [{id, name, input, bytes}]
 * @property {string | null} usage - JSON {promptTokens, completionTokens}
 * @property {string | null} pinned_flow_ids - JSON array of flow ids
 */

/**
 * @param {import("better-sqlite3").Database} db
 * @param {{ title?: string, tsMs?: number }} [opts]
 * @returns {ChatSessionRow}
 */
export function createChatSession(db, opts = {}) {
	const row = {
		id: 0,
		created_ms: opts.tsMs ?? Date.now(),
		title: opts.title ?? "",
		mode: /** @type {"readonly"} */ ("readonly"),
		write_used: 0,
		write_limit: 20,
	};
	row.id = Number(
		db
			.prepare(
				"INSERT INTO chat_session (created_ms, title) VALUES (@created_ms, @title)",
			)
			.run(row).lastInsertRowid,
	);
	return row;
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {number} [limit]
 * @returns {ChatSessionRow[]}
 */
export function listChatSessions(db, limit = 100) {
	return /** @type {ChatSessionRow[]} */ (
		db
			.prepare(
				"SELECT * FROM chat_session ORDER BY created_ms DESC, id DESC LIMIT ?",
			)
			.all(limit)
	);
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {number} id
 * @returns {ChatSessionRow | undefined}
 */
export function getChatSession(db, id) {
	return /** @type {ChatSessionRow | undefined} */ (
		db.prepare("SELECT * FROM chat_session WHERE id = ?").get(id)
	);
}

/**
 * Switches a session between read-only and write mode (M11). Returns the
 * updated row, or undefined when the session does not exist.
 * @param {import("better-sqlite3").Database} db
 * @param {number} id
 * @param {"readonly" | "write"} mode
 * @returns {ChatSessionRow | undefined}
 */
export function setChatSessionMode(db, id, mode) {
	const info = db
		.prepare("UPDATE chat_session SET mode = @mode WHERE id = @id")
		.run({ mode, id });
	if (info.changes === 0) return undefined;
	return getChatSession(db, id);
}

/**
 * Counts one approved send against the session's write budget. The
 * budget check itself lives in agent/guard.js — this only records.
 * @param {import("better-sqlite3").Database} db
 * @param {number} id
 * @returns {ChatSessionRow | undefined}
 */
export function bumpChatSessionWriteUsed(db, id) {
	db.prepare(
		"UPDATE chat_session SET write_used = write_used + 1 WHERE id = ?",
	).run(id);
	return getChatSession(db, id);
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {number} id
 * @returns {boolean} true when a row was deleted (messages cascade)
 */
export function deleteChatSession(db, id) {
	const info = db.prepare("DELETE FROM chat_session WHERE id = ?").run(id);
	return info.changes > 0;
}

/**
 * @typedef {Object} ChatMessageInput
 * @property {number} sessionId
 * @property {"user" | "assistant"} role
 * @property {string} content
 * @property {{ id: string, name: string, input: unknown, bytes: number }[]} [toolCalls]
 * @property {{ promptTokens: number, completionTokens: number }} [usage]
 * @property {number[]} [pinnedFlowIds]
 * @property {number} [tsMs]
 */

/**
 * @param {import("better-sqlite3").Database} db
 * @param {ChatMessageInput} message
 * @returns {ChatMessageRow}
 */
export function addChatMessage(db, message) {
	const row = {
		id: 0,
		session_id: message.sessionId,
		ts_ms: message.tsMs ?? Date.now(),
		role: message.role,
		content: message.content,
		tool_calls:
			message.toolCalls === undefined
				? null
				: JSON.stringify(message.toolCalls),
		usage: message.usage === undefined ? null : JSON.stringify(message.usage),
		pinned_flow_ids:
			message.pinnedFlowIds === undefined
				? null
				: JSON.stringify(message.pinnedFlowIds),
	};
	row.id = Number(
		db
			.prepare(
				`INSERT INTO chat_message (session_id, ts_ms, role, content, tool_calls, usage, pinned_flow_ids)
				 VALUES (@session_id, @ts_ms, @role, @content, @tool_calls, @usage, @pinned_flow_ids)`,
			)
			.run(row).lastInsertRowid,
	);
	return /** @type {ChatMessageRow} */ (
		db.prepare("SELECT * FROM chat_message WHERE id = ?").get(row.id)
	);
}

/**
 * Messages of one session in order. Tool-call JSON columns stay raw —
 * callers parse them when they need the values.
 * @param {import("better-sqlite3").Database} db
 * @param {number} sessionId
 * @returns {ChatMessageRow[]}
 */
export function getChatMessages(db, sessionId) {
	return /** @type {ChatMessageRow[]} */ (
		db
			.prepare(
				"SELECT * FROM chat_message WHERE session_id = ? ORDER BY id ASC",
			)
			.all(sessionId)
	);
}

/**
 * @typedef {Object} AgentTaskRow
 * @property {number} id
 * @property {string} goal
 * @property {"pending" | "running" | "done" | "error" | "cancelled"} status
 * @property {number} steps_used
 * @property {number} step_limit
 * @property {string | null} result
 * @property {string | null} error
 * @property {string | null} usage - JSON: prompt/completion tokens, rounds
 * @property {number} created_ms
 * @property {number | null} finished_ms
 */

/**
 * @param {import("better-sqlite3").Database} db
 * @param {{ goal: string, stepLimit?: number, tsMs?: number }} task
 * @returns {AgentTaskRow}
 */
export function createAgentTask(db, task) {
	const info = db
		.prepare(
			`INSERT INTO agent_task (goal, status, steps_used, step_limit, created_ms)
			 VALUES (?, 'pending', 0, ?, ?)`,
		)
		.run(task.goal, task.stepLimit ?? 25, task.tsMs ?? Date.now());
	const id = Number(info.lastInsertRowid);
	return /** @type {AgentTaskRow} */ (
		db.prepare("SELECT * FROM agent_task WHERE id = ?").get(id)
	);
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {number} id
 * @returns {AgentTaskRow | undefined}
 */
export function getAgentTask(db, id) {
	return /** @type {AgentTaskRow | undefined} */ (
		db.prepare("SELECT * FROM agent_task WHERE id = ?").get(id)
	);
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {number} [limit]
 * @returns {AgentTaskRow[]}
 */
export function listAgentTasks(db, limit = 100) {
	return /** @type {AgentTaskRow[]} */ (
		db.prepare("SELECT * FROM agent_task ORDER BY id DESC LIMIT ?").all(limit)
	);
}

/**
 * Lifecycle transition guarded by the current status — two callers (the run
 * loop finishing, the user cancelling) must not race past each other.
 * @param {import("better-sqlite3").Database} db
 * @param {number} id
 * @param {"running" | "done" | "error" | "cancelled"} status
 * @param {{ error?: string, result?: string, usage?: { promptTokens: number, completionTokens: number, rounds: number }, finishedMs?: number }} [patch]
 * @returns {boolean} true when the transition applied
 */
export function setAgentTaskStatus(db, id, status, patch = {}) {
	const info = db
		.prepare(
			`UPDATE agent_task SET
			   status = @status,
			   error = COALESCE(@error, error),
			   result = COALESCE(@result, result),
			   usage = COALESCE(@usage, usage),
			   finished_ms = COALESCE(@finishedMs, finished_ms)
			 WHERE id = @id AND status IN ('pending', 'running')`,
		)
		.run({
			id,
			status,
			error: patch.error ?? null,
			result: patch.result ?? null,
			usage: patch.usage === undefined ? null : JSON.stringify(patch.usage),
			finishedMs: patch.finishedMs ?? null,
		});
	return info.changes > 0;
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {number} id
 * @param {number} stepsUsed
 * @returns {boolean}
 */
export function setAgentTaskProgress(db, id, stepsUsed) {
	const info = db
		.prepare("UPDATE agent_task SET steps_used = ? WHERE id = ?")
		.run(stepsUsed, id);
	return info.changes > 0;
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {number} id
 * @returns {boolean} true when a row was deleted (steps cascade)
 */
export function deleteAgentTask(db, id) {
	const info = db.prepare("DELETE FROM agent_task WHERE id = ?").run(id);
	return info.changes > 0;
}

/**
 * @typedef {Object} AgentStepRow
 * @property {number} id
 * @property {number} task_id
 * @property {number} idx
 * @property {"tool-call" | "tool-result" | "report"} kind
 * @property {string | null} name
 * @property {string} content
 * @property {number} ts_ms
 */

/**
 * Appends one journal entry. Like `addWsMessage`, a step whose task was
 * deleted while the run was in flight is dropped instead of failing the run.
 * @param {import("better-sqlite3").Database} db
 * @param {{ taskId: number, idx: number, kind: "tool-call" | "tool-result" | "report", name?: string, content: string, tsMs?: number }} step
 * @returns {number} the new agent_step id, or 0 when the task is gone
 */
export function addAgentStep(db, step) {
	try {
		const info = db
			.prepare(
				`INSERT INTO agent_step (task_id, idx, kind, name, content, ts_ms)
				 VALUES (@taskId, @idx, @kind, @name, @content, @tsMs)`,
			)
			.run({
				taskId: step.taskId,
				idx: step.idx,
				kind: step.kind,
				name: step.name ?? null,
				content: step.content,
				tsMs: step.tsMs ?? Date.now(),
			});
		return Number(info.lastInsertRowid);
	} catch (error) {
		if (
			/** @type {{ code?: string }} */ (error).code !==
			"SQLITE_CONSTRAINT_FOREIGNKEY"
		) {
			throw error;
		}
		return 0;
	}
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {number} taskId
 * @returns {AgentStepRow[]}
 */
export function listAgentSteps(db, taskId) {
	return /** @type {AgentStepRow[]} */ (
		db
			.prepare(
				"SELECT * FROM agent_step WHERE task_id = ? ORDER BY idx ASC, id ASC",
			)
			.all(taskId)
	);
}

/**
 * @typedef {Object} ScanJobRow
 * @property {number} id
 * @property {number} ts_ms
 * @property {"running" | "done" | "cancelled" | "error"} state
 * @property {number | null} flow_id
 * @property {"http" | "https"} scheme
 * @property {string} host
 * @property {number} port
 * @property {string} method
 * @property {string} target
 * @property {string} request_b64
 * @property {string} plan_hash
 * @property {string} checks
 * @property {string} points
 * @property {string} config
 * @property {number} total
 * @property {number} completed
 * @property {number} finding_count
 * @property {number | null} baseline_status
 * @property {number | null} baseline_len
 * @property {string | null} error
 */

/**
 * @typedef {Object} ScanJobInput
 * @property {number | null} flowId
 * @property {"http" | "https"} scheme
 * @property {string} host
 * @property {number} port
 * @property {string} method
 * @property {string} target
 * @property {string} requestB64
 * @property {string} planHash
 * @property {string[]} checks
 * @property {unknown[]} points
 * @property {Record<string, unknown>} config
 * @property {number} total
 * @property {number} [tsMs]
 */

/**
 * @typedef {Object} ScanFindingRow
 * @property {number} id
 * @property {number} job_id
 * @property {number} ts_ms
 * @property {string} check_id
 * @property {"low" | "medium" | "high"} severity
 * @property {string} title
 * @property {string} point
 * @property {string} payload
 * @property {number | null} flow_id
 * @property {string} evidence
 */

/**
 * @typedef {Object} ScanFindingInput
 * @property {number} jobId
 * @property {string} checkId
 * @property {"low" | "medium" | "high"} severity
 * @property {string} title
 * @property {string} point
 * @property {string} payload
 * @property {number | null} [flowId]
 * @property {string} [evidence]
 * @property {number} [tsMs]
 */

/**
 * @param {import("better-sqlite3").Database} db
 * @param {ScanJobInput} job
 * @returns {number} the new scan_job id
 */
export function createScanJob(db, job) {
	const info = db
		.prepare(
			`INSERT INTO scan_job (
				 ts_ms, state, flow_id, scheme, host, port, method, target,
				 request_b64, plan_hash, checks, points, config, total
			 ) VALUES (
				 @tsMs, 'running', @flowId, @scheme, @host, @port, @method, @target,
				 @requestB64, @planHash, @checks, @points, @config, @total
			 )`,
		)
		.run({
			tsMs: job.tsMs ?? Date.now(),
			flowId: job.flowId,
			scheme: job.scheme,
			host: job.host,
			port: job.port,
			method: job.method,
			target: job.target,
			requestB64: job.requestB64,
			planHash: job.planHash,
			checks: JSON.stringify(job.checks),
			points: JSON.stringify(job.points),
			config: JSON.stringify(job.config),
			total: job.total,
		});
	return Number(info.lastInsertRowid);
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {number} id
 * @param {{ state?: string, completed?: number, findingCount?: number, baselineStatus?: number | null, baselineLen?: number | null, error?: string | null }} patch
 * @returns {boolean} whether any column changed
 */
export function updateScanJob(db, id, patch) {
	/** @type {string[]} */
	const sets = [];
	/** @type {Record<string, unknown>} */
	const params = { id };
	if (patch.state !== undefined) {
		sets.push("state = @state");
		params.state = patch.state;
	}
	if (patch.completed !== undefined) {
		sets.push("completed = @completed");
		params.completed = patch.completed;
	}
	if (patch.findingCount !== undefined) {
		sets.push("finding_count = @findingCount");
		params.findingCount = patch.findingCount;
	}
	if (patch.baselineStatus !== undefined) {
		sets.push("baseline_status = @baselineStatus");
		params.baselineStatus = patch.baselineStatus;
	}
	if (patch.baselineLen !== undefined) {
		sets.push("baseline_len = @baselineLen");
		params.baselineLen = patch.baselineLen;
	}
	if (patch.error !== undefined) {
		sets.push("error = @error");
		params.error = patch.error;
	}
	if (sets.length === 0) return false;
	const info = db
		.prepare(`UPDATE scan_job SET ${sets.join(", ")} WHERE id = @id`)
		.run(params);
	return info.changes > 0;
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {number} id
 * @returns {ScanJobRow | undefined}
 */
export function getScanJob(db, id) {
	return /** @type {ScanJobRow | undefined} */ (
		db.prepare("SELECT * FROM scan_job WHERE id = ?").get(id)
	);
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {{ limit?: number, offset?: number }} [opts]
 * @returns {ScanJobRow[]}
 */
export function listScanJobs(db, opts = {}) {
	return /** @type {ScanJobRow[]} */ (
		db
			.prepare(
				"SELECT * FROM scan_job ORDER BY ts_ms DESC, id DESC LIMIT @limit OFFSET @offset",
			)
			.all({ limit: opts.limit ?? 50, offset: opts.offset ?? 0 })
	);
}

/**
 * Stores one finding. The unique key (job, check, point, payload) makes a
 * repeated insert a no-op instead of an error, so a rescan of the same plan
 * cannot duplicate a hit.
 * @param {import("better-sqlite3").Database} db
 * @param {ScanFindingInput} finding
 * @returns {number} the new row id, or 0 when it was already there
 */
export function addScanFinding(db, finding) {
	const info = db
		.prepare(
			`INSERT OR IGNORE INTO scan_finding (
				 job_id, ts_ms, check_id, severity, title, point, payload,
				 flow_id, evidence
			 ) VALUES (
				 @jobId, @tsMs, @checkId, @severity, @title, @point, @payload,
				 @flowId, @evidence
			 )`,
		)
		.run({
			jobId: finding.jobId,
			tsMs: finding.tsMs ?? Date.now(),
			checkId: finding.checkId,
			severity: finding.severity,
			title: finding.title,
			point: finding.point,
			payload: finding.payload,
			flowId: finding.flowId ?? null,
			evidence: finding.evidence ?? "",
		});
	return info.changes === 0 ? 0 : Number(info.lastInsertRowid);
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {number} jobId
 * @param {{ limit?: number, offset?: number, severity?: string }} [opts]
 * @returns {ScanFindingRow[]}
 */
export function listScanFindings(db, jobId, opts = {}) {
	const severity =
		opts.severity === undefined ? "" : "AND severity = @severity";
	return /** @type {ScanFindingRow[]} */ (
		db
			.prepare(
				`SELECT * FROM scan_finding WHERE job_id = @jobId ${severity}
				 ORDER BY id LIMIT @limit OFFSET @offset`,
			)
			.all({
				jobId,
				severity: opts.severity ?? null,
				limit: opts.limit ?? 500,
				offset: opts.offset ?? 0,
			})
	);
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {number} jobId
 * @param {{ severity?: string }} [opts] - filter, so a filtered list and its
 *   total agree
 * @returns {number}
 */
export function countScanFindings(db, jobId, opts = {}) {
	const where = opts.severity === undefined ? "" : "AND severity = @severity";
	const row = /** @type {{ n: number }} */ (
		db
			.prepare(
				`SELECT COUNT(*) AS n FROM scan_finding WHERE job_id = @jobId ${where}`,
			)
			.get({ jobId, severity: opts.severity ?? null })
	);
	return row.n;
}

/**
 * @typedef {Object} OastTokenRow
 * @property {number} id
 * @property {string} token
 * @property {number} ts_ms
 * @property {string} note
 * @property {number | null} flow_id
 * @property {string} label
 */

/**
 * @typedef {Object} OastInteractionRow
 * @property {number} id
 * @property {number | null} token_id
 * @property {string} token
 * @property {number} ts_ms
 * @property {string} remote_addr
 * @property {string} method
 * @property {string} path
 * @property {string} host_header
 * @property {string} headers
 * @property {Buffer | null} body
 * @property {number} body_len
 * @property {0 | 1} truncated
 */

/**
 * @param {import("better-sqlite3").Database} db
 * @param {{ token: string, note?: string, flowId?: number | null, label?: string, tsMs?: number }} input
 * @returns {number} the new token id
 */
export function createOastToken(db, input) {
	const info = db
		.prepare(
			`INSERT INTO oast_token (token, ts_ms, note, flow_id, label)
			 VALUES (@token, @tsMs, @note, @flowId, @label)`,
		)
		.run({
			token: input.token,
			tsMs: input.tsMs ?? Date.now(),
			note: input.note ?? "",
			flowId: input.flowId ?? null,
			label: input.label ?? "",
		});
	return Number(info.lastInsertRowid);
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {string} token
 * @returns {OastTokenRow | undefined}
 */
export function getOastTokenByValue(db, token) {
	return /** @type {OastTokenRow | undefined} */ (
		db.prepare("SELECT * FROM oast_token WHERE token = ?").get(token)
	);
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {{ limit?: number, offset?: number }} [opts]
 * @returns {OastTokenRow[]}
 */
export function listOastTokens(db, opts = {}) {
	return /** @type {OastTokenRow[]} */ (
		db
			.prepare(
				"SELECT * FROM oast_token ORDER BY id DESC LIMIT @limit OFFSET @offset",
			)
			.all({ limit: opts.limit ?? 100, offset: opts.offset ?? 0 })
	);
}

/**
 * Records one callback. The row is written even when the token is unknown —
 * an unexplained callback is still evidence.
 * @param {import("better-sqlite3").Database} db
 * @param {object} interaction
 * @param {string} interaction.token
 * @param {number | null} [interaction.tokenId]
 * @param {string} [interaction.remoteAddr]
 * @param {string} [interaction.method]
 * @param {string} [interaction.path]
 * @param {string} [interaction.hostHeader]
 * @param {unknown[]} [interaction.headers]
 * @param {Buffer | null} [interaction.body]
 * @param {number} [interaction.bodyLen]
 * @param {boolean} [interaction.truncated]
 * @param {number} [interaction.tsMs]
 * @returns {number} the new interaction id
 */
export function addOastInteraction(db, interaction) {
	const info = db
		.prepare(
			`INSERT INTO oast_interaction (
				 token_id, token, ts_ms, remote_addr, method, path, host_header,
				 headers, body, body_len, truncated
			 ) VALUES (
				 @tokenId, @token, @tsMs, @remoteAddr, @method, @path, @hostHeader,
				 @headers, @body, @bodyLen, @truncated
			 )`,
		)
		.run({
			tokenId: interaction.tokenId ?? null,
			token: interaction.token,
			tsMs: interaction.tsMs ?? Date.now(),
			remoteAddr: interaction.remoteAddr ?? "",
			method: interaction.method ?? "",
			path: interaction.path ?? "",
			hostHeader: interaction.hostHeader ?? "",
			headers: JSON.stringify(interaction.headers ?? []),
			body: interaction.body ?? null,
			bodyLen: interaction.bodyLen ?? interaction.body?.length ?? 0,
			truncated: interaction.truncated === true ? 1 : 0,
		});
	return Number(info.lastInsertRowid);
}

/**
 * Callbacks, newest first; filtered by token when asked.
 * @param {import("better-sqlite3").Database} db
 * @param {{ tokenId?: number, token?: string, limit?: number, offset?: number }} [opts]
 * @returns {OastInteractionRow[]}
 */
export function listOastInteractions(db, opts = {}) {
	/** @type {string[]} */
	const where = [];
	if (opts.tokenId !== undefined) where.push("token_id = @tokenId");
	if (opts.token !== undefined) where.push("token = @token");
	const clause = where.length === 0 ? "" : `WHERE ${where.join(" AND ")}`;
	return /** @type {OastInteractionRow[]} */ (
		db
			.prepare(
				`SELECT * FROM oast_interaction ${clause}
				 ORDER BY id DESC LIMIT @limit OFFSET @offset`,
			)
			.all({
				tokenId: opts.tokenId ?? null,
				token: opts.token ?? null,
				limit: opts.limit ?? 100,
				offset: opts.offset ?? 0,
			})
	);
}

/**
 * @param {import("better-sqlite3").Database} db
 * @returns {number} rows removed
 */
export function clearOastInteractions(db) {
	return db.prepare("DELETE FROM oast_interaction").run().changes;
}

/**
 * @typedef {Object} DomSinkRow
 * @property {number} id
 * @property {number} ts_ms
 * @property {string} sink
 * @property {string} target
 * @property {string} page_url
 * @property {string} frame_url
 * @property {string} value
 * @property {number} value_len
 * @property {0 | 1} truncated
 * @property {number | null} flow_id
 */

/**
 * @typedef {Object} DomSinkInput
 * @property {string} sink
 * @property {string} [target]
 * @property {string} [pageUrl]
 * @property {string} [frameUrl]
 * @property {string} [value]
 * @property {number} [valueLen]
 * @property {boolean} [truncated]
 * @property {number | null} [flowId]
 * @property {number} [tsMs]
 */

/**
 * Records one DOM sink hit. The values come from a page, so the caller caps
 * what it stores; the true length travels next to it either way.
 * @param {import("better-sqlite3").Database} db
 * @param {DomSinkInput} event
 * @returns {number} the new row id
 */
export function addDomSinkEvent(db, event) {
	const info = db
		.prepare(
			`INSERT INTO dom_sink_event (
				 ts_ms, sink, target, page_url, frame_url, value, value_len,
				 truncated, flow_id
			 ) VALUES (
				 @tsMs, @sink, @target, @pageUrl, @frameUrl, @value, @valueLen,
				 @truncated, @flowId
			 )`,
		)
		.run({
			tsMs: event.tsMs ?? Date.now(),
			sink: event.sink,
			target: event.target ?? "",
			pageUrl: event.pageUrl ?? "",
			frameUrl: event.frameUrl ?? "",
			value: event.value ?? "",
			valueLen: event.valueLen ?? event.value?.length ?? 0,
			truncated: event.truncated === true ? 1 : 0,
			flowId: event.flowId ?? null,
		});
	return Number(info.lastInsertRowid);
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {{ limit?: number, offset?: number, flowId?: number }} [opts]
 * @returns {DomSinkRow[]}
 */
export function listDomSinkEvents(db, opts = {}) {
	const where = opts.flowId === undefined ? "" : "WHERE flow_id = @flowId";
	return /** @type {DomSinkRow[]} */ (
		db
			.prepare(
				`SELECT * FROM dom_sink_event ${where}
				 ORDER BY id DESC LIMIT @limit OFFSET @offset`,
			)
			.all({
				flowId: opts.flowId ?? null,
				limit: opts.limit ?? 100,
				offset: opts.offset ?? 0,
			})
	);
}

/**
 * The newest flow the proxy recorded for a URL — what "send this page to
 * Repeater" needs, because the page itself has no idea which flow it is.
 * An exact target match wins; a path match (any query string) is the fallback.
 * @param {import("better-sqlite3").Database} db
 * @param {string} url
 * @returns {FlowRow | undefined}
 */
export function findFlowForUrl(db, url) {
	/** @type {URL} */
	let parsed;
	try {
		parsed = new URL(url);
	} catch {
		return undefined;
	}
	const scheme = parsed.protocol === "https:" ? "https" : "http";
	const port = Number(
		parsed.port === "" ? (scheme === "https" ? 443 : 80) : parsed.port,
	);
	const target = `${parsed.pathname}${parsed.search}`;
	const exact = /** @type {FlowRow | undefined} */ (
		db
			.prepare(
				`SELECT * FROM flow
				 WHERE scheme = @scheme AND host = @host COLLATE NOCASE
				   AND port = @port AND target = @target
				 ORDER BY id DESC LIMIT 1`,
			)
			.get({ scheme, host: parsed.hostname, port, target })
	);
	if (exact !== undefined) return exact;
	return /** @type {FlowRow | undefined} */ (
		db
			.prepare(
				`SELECT * FROM flow
				 WHERE scheme = @scheme AND host = @host COLLATE NOCASE
				   AND port = @port AND (target = @path OR target LIKE @pathPrefix)
				 ORDER BY id DESC LIMIT 1`,
			)
			.get({
				scheme,
				host: parsed.hostname,
				port,
				path: parsed.pathname,
				pathPrefix: `${parsed.pathname}?%`,
			})
	);
}
