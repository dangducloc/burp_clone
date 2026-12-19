// Flow create/finish/read, bodies, listing/search and annotations.
// Split out of repo.js by table group so no file crosses the 400-line rule;
// re-exported from ../repo.js (the public path).

// row/input typedefs live in ../repo.js; alias them into this module's scope
/** @typedef {import("./repo.js").FlowRow} FlowRow */
/** @typedef {import("./repo.js").FlowInput} FlowInput */
/** @typedef {import("./repo.js").FlowFinish} FlowFinish */
/** @typedef {import("./repo.js").FlowText} FlowText */
/** @typedef {import("./repo.js").ConnEventRow} ConnEventRow */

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
			     res_content_type = COALESCE(@resContentType, res_content_type),
			     fidelity = COALESCE(@fidelity, fidelity),
			     cause = COALESCE(@cause, cause)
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
			fidelity: patch.fidelity ?? null,
			cause: patch.cause ?? null,
		});
	return info.changes === 1;
}

/**
 * Marks a still-pending flow's fidelity — used when Match & Replace re-framed
 * the request so the wire bytes diverge from the stored raw record (the raw
 * bytes themselves stay original). Fails silently on an already-finished
 * flow: the wire record is frozen there.
 * @param {import("better-sqlite3").Database} db
 * @param {number} id
 * @param {"raw" | "reconstructed"} fidelity
 * @returns {boolean} true when applied
 */
export function markFlowFidelity(db, id, fidelity) {
	const info = db
		.prepare(
			"UPDATE flow SET fidelity = @fidelity WHERE id = @id AND state = 'pending'",
		)
		.run({ id, fidelity });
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
