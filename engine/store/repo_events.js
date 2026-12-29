// Audit log, conn events, browser events, WebSocket history and trailers.
// Split out of repo.js by table group so no file crosses the 400-line rule;
// re-exported from ../repo.js (the public path).

// row typedefs live in ../repo.js; alias them into this module's scope
/** @typedef {import("./repo.js").AuditRow} AuditRow */
/** @typedef {import("./repo.js").ScopeRuleRow} ScopeRuleRow */

import { appendAuditEntry } from "./audit_chain.js";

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
 * Appends one audit entry — hash-chained (Stage 1.3): seq/prev_hash/
 * entry_hash are computed and committed in one writer transaction
 * (audit_chain.js). The signature and call sites are unchanged.
 * @param {import("better-sqlite3").Database} db
 * @param {AuditEntry} entry
 * @returns {number} the new audit_log id
 */
export function addAuditEntry(db, entry) {
	return appendAuditEntry(db, entry);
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
 * @property {import("../pipeline/failure_cause.js").FailureCause | null} [cause]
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
			"INSERT INTO conn_event (ts_ms, host, port, kind, detail, flow_id, cause) VALUES (@tsMs, @host, @port, @kind, @detail, @flowId, @cause)",
		)
		.run({
			tsMs: event.tsMs ?? Date.now(),
			host: event.host,
			port: event.port ?? null,
			kind: event.kind,
			detail: event.detail ?? null,
			flowId: event.flowId ?? null,
			cause: event.cause ?? null,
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
 * @property {"forwarded" | "edited" | "dropped"} disposition
 * @property {"intercept" | "rule" | null} via
 * @property {Buffer | null} original_payload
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
 * @property {"forwarded" | "edited" | "dropped"} [disposition]
 * @property {"intercept" | "rule" | null} [via]
 * @property {Buffer | null} [originalPayload]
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
				`INSERT INTO ws_message
				 (flow_id, direction, opcode, payload, size, note, disposition, via, original_payload, ts_ms)
				 VALUES (@flowId, @direction, @opcode, @payload, @size, @note, @disposition, @via, @originalPayload, @tsMs)`,
			)
			.run({
				flowId: message.flowId,
				direction: message.direction,
				opcode: message.opcode,
				payload: message.payload ?? null,
				size: message.size ?? message.payload?.length ?? 0,
				note: message.note ?? null,
				disposition: message.disposition ?? "forwarded",
				via: message.via ?? null,
				originalPayload: message.originalPayload ?? null,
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
