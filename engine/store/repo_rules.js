// Scope-rule toggles, match&replace rules and bulk flow deletion.
// Split out of repo.js by table group so no file crosses the 400-line rule;
// re-exported from ../repo.js (the public path).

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
 * @property {"request" | "response" | "header" | "body" | "ws_client_to_server" | "ws_server_to_client"} target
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
 * @property {"request" | "response" | "header" | "body" | "ws_client_to_server" | "ws_server_to_client"} target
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
 * SQLite binds at most 32,766 parameters in one statement (measured on
 * SQLite 3.53.4: 32,766 is fine, 32,767 fails with "too many SQL
 * variables"). Bulk deletions are chunked well below that.
 */
const DELETE_CHUNK = 500;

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
	let deleted = 0;
	for (let offset = 0; offset < ids.length; offset += DELETE_CHUNK) {
		const chunk = ids.slice(offset, offset + DELETE_CHUNK);
		const placeholders = chunk.map(() => "?").join(",");
		db.prepare(`DELETE FROM flow_text WHERE flow_id IN (${placeholders})`).run(
			...chunk,
		);
		const info = db
			.prepare(`DELETE FROM flow WHERE id IN (${placeholders})`)
			.run(...chunk);
		deleted += Number(info.changes);
	}
	return deleted;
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
