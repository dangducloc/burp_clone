import { mapFlowId, requiredValue } from "./snapshot_merge_flows.js";
import { snapshotRows } from "./snapshot_policy.js";

// OAST evidence copied during live snapshot merge: the token table and the
// interaction rows. Token reuse on collision keeps interactions attached.

/**
 * OAST token strings are evidence identifiers. Reuse an existing live token on
 * collision, while keeping unknown interactions unknown (token_id NULL).
 * @param {import("better-sqlite3").Database} db
 * @param {import("better-sqlite3").Database} snap
 * @param {number} formatVersion
 * @param {Map<number, number>} flowIds
 */
export function mergeOastEvidence(db, snap, formatVersion, flowIds) {
	const tokens = snapshotRows(snap, "oast_token", formatVersion);
	const insertToken = db.prepare(
		`INSERT INTO oast_token (token, ts_ms, note, flow_id, label)
		 VALUES (@token, @ts_ms, @note, @flow_id, @label)`,
	);
	const findToken = db.prepare("SELECT id FROM oast_token WHERE token = ?");
	/** @type {Map<number, number>} */
	const tokenIds = new Map();
	let reused = 0;
	for (const row of tokens) {
		const token = requiredValue(row, "token", formatVersion, undefined);
		const existing = findToken.get(token);
		let newId;
		if (existing !== undefined) {
			newId = Number(/** @type {{ id: number }} */ (existing).id);
			reused += 1;
		} else {
			newId = Number(
				insertToken.run({
					token,
					ts_ms: requiredValue(row, "ts_ms", formatVersion, undefined),
					note: requiredValue(row, "note", formatVersion, undefined),
					flow_id: mapFlowId(flowIds, row.flow_id),
					label: requiredValue(row, "label", formatVersion, undefined),
				}).lastInsertRowid,
			);
		}
		tokenIds.set(Number(row.id), newId);
	}

	const interactions = snapshotRows(snap, "oast_interaction", formatVersion);
	const insertInteraction = db.prepare(
		`INSERT INTO oast_interaction (token_id, token, ts_ms, remote_addr, method,
		 path, host_header, headers, body, body_len, truncated)
		 VALUES (@token_id, @token, @ts_ms, @remote_addr, @method, @path,
		 @host_header, @headers, @body, @body_len, @truncated)`,
	);
	/** @type {Map<number, number>} */
	const interactionIds = new Map();
	for (const row of interactions) {
		/** @type {Record<string, unknown>} */
		const params = {
			token_id:
				typeof row.token_id === "number"
					? (tokenIds.get(row.token_id) ?? null)
					: null,
		};
		for (const column of [
			"token",
			"ts_ms",
			"remote_addr",
			"method",
			"path",
			"host_header",
			"headers",
			"body",
			"body_len",
			"truncated",
		]) {
			params[column] = requiredValue(row, column, formatVersion, undefined);
		}
		const info = insertInteraction.run(params);
		interactionIds.set(Number(row.id), Number(info.lastInsertRowid));
	}
	return {
		tokens: tokens.length,
		interactions: interactions.length,
		reused,
		interactionIds,
	};
}
