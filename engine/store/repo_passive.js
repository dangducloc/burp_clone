// Passive-check findings and observe-only hooks.
// Split out of repo.js by table group so no file crosses the 400-line rule;
// re-exported from ../repo.js (the public path).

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
