// Login macros and the sitemap aggregation query.
// Split out of repo.js by table group so no file crosses the 400-line rule;
// re-exported from ../repo.js (the public path).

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
