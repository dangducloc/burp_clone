// Active-scanner jobs and findings.
// Split out of repo.js by table group so no file crosses the 400-line rule;
// re-exported from ../repo.js (the public path).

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
