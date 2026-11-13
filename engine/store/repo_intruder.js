// Intruder job and result persistence.
// Split out of repo.js by table group so no file crosses the 400-line rule;
// re-exported from ../repo.js (the public path).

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
