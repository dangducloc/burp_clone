// Metadata-only History queries. The scalar summary columns are bounded and
// never carry wire bytes, body references, annotations, or TLS JSON.

/** @typedef {import("./repo.js").FlowRow} FlowRow */

const SUMMARY_COLUMNS = [
	"id",
	"ts_ms",
	"duration_ms",
	"source",
	"state",
	"error",
	"cause",
	"fidelity",
	"in_scope",
	"scheme",
	"host",
	"port",
	"method",
	"target",
	"http_version",
	"status",
	"req_content_type",
	"res_content_type",
	"req_body_len",
	"req_body_seen",
	"req_body_truncated",
	"res_body_len",
	"res_body_seen",
	"res_body_truncated",
	"parent_flow_id",
];

const SELECT = `SELECT ${SUMMARY_COLUMNS.join(", ")} FROM flow`;

/**
 * @typedef {Object} SummaryFilters
 * @property {number} [limit]
 * @property {number} [offset]
 * @property {string} [source]
 * @property {string} [host]
 * @property {string} [target]
 * @property {boolean} [inScope]
 * @property {number} [beforeTs] - keyset upper bound (ts_ms, id)
 * @property {number} [beforeId]
 */

/**
 * @param {SummaryFilters} opts
 * @param {Record<string, unknown>} params
 */
function filtersToSql(opts, params) {
	/** @type {string[]} */
	const where = [];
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
	if (opts.beforeTs !== undefined && opts.beforeId !== undefined) {
		where.push("(ts_ms < @beforeTs OR (ts_ms = @beforeTs AND id < @beforeId))");
		params.beforeTs = opts.beforeTs;
		params.beforeId = opts.beforeId;
	}
	return where.length === 0 ? "" : ` WHERE ${where.join(" AND ")}`;
}

/**
 * One History page with scalar metadata only. `beforeTs` + `beforeId` paginate
 * the stable `(ts_ms DESC, id DESC)` order without an OFFSET scan.
 * @param {import("better-sqlite3").Database} db
 * @param {SummaryFilters} [opts]
 * @returns {Omit<FlowRow, "req_body_ref" | "res_body_ref" | "tls_info" | "tags" | "notes" | "exchange_id">[]}
 */
export function listFlowSummaries(db, opts = {}) {
	const params = { limit: opts.limit ?? 500, offset: opts.offset ?? 0 };
	const sql = `${SELECT}${filtersToSql(opts, params)}
		 ORDER BY ts_ms DESC, id DESC LIMIT @limit OFFSET @offset`;
	return /** @type {any[]} */ (db.prepare(sql).all(params));
}

/**
 * Scalar summaries for full-text matches, ranked by FTS. `q` uses FTS5
 * syntax; an invalid raw query is retried as a quoted phrase.
 * @param {import("better-sqlite3").Database} db
 * @param {string} query
 * @param {Omit<SummaryFilters, "beforeTs" | "beforeId">} [opts]
 */
export function searchFlowSummaries(db, query, opts = {}) {
	const params = { limit: opts.limit ?? 500, offset: opts.offset ?? 0 };
	/** @param {string} match @returns {any[]} */
	const run = (match) =>
		/** @type {any[]} */ (
			db
				.prepare(`${SELECT} AS f
				 JOIN (SELECT rowid, rank FROM flow_fts WHERE flow_fts MATCH @match) AS m
				   ON m.rowid = f.id
				 ORDER BY m.rank LIMIT @limit OFFSET @offset`)
				.all({ ...params, match })
		);
	try {
		return run(query);
	} catch (firstError) {
		try {
			return run(`"${query.replaceAll('"', " ")}"`);
		} catch {
			throw firstError;
		}
	}
}

/**
 * The true match count, independent of the page size and offset.
 * @param {import("better-sqlite3").Database} db
 * @param {string} query
 */
export function countSearchFlows(db, query) {
	/** @param {string} match @returns {number} */
	const run = (match) => {
		const row = /** @type {{ n: number }} */ (
			db
				.prepare(
					"SELECT COUNT(*) AS n FROM flow_fts WHERE flow_fts MATCH @match",
				)
				.get({ match })
		);
		return row.n;
	};
	try {
		return run(query);
	} catch (firstError) {
		try {
			return run(`"${query.replaceAll('"', " ")}"`);
		} catch {
			throw firstError;
		}
	}
}

/**
 * Counts the same filter shape as {@link listFlowSummaries}.
 * @param {import("better-sqlite3").Database} db
 * @param {Omit<SummaryFilters, "limit" | "offset" | "beforeTs" | "beforeId">} [opts]
 */
export function countFlowSummaries(db, opts = {}) {
	// The count describes the full filtered result, not the keyset remainder.
	const filters = {
		...opts,
		beforeTs: undefined,
		beforeId: undefined,
	};
	const params = {};
	const sql = `SELECT COUNT(*) AS n FROM flow${filtersToSql(filters, params)}`;
	return /** @type {{ n: number }} */ (db.prepare(sql).get(params)).n;
}
