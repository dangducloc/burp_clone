// Extension run records (Phase 4.1 Stage 4.1.5): the evidence payload for
// the `extension_run` evidence kind. Written once per invoke_extension
// execution with the redacted result; read by the case timeline and the
// snapshot merge (which remaps ids — the registry itself never travels).
import { validateExtensionManifest } from "./manifest.js";

/**
 * @typedef {Object} ExtensionRunRow
 * @property {number} id
 * @property {number} ts_ms
 * @property {string} extension_id
 * @property {string} version
 * @property {string} bundle_hash
 * @property {string} actor
 * @property {0 | 1} ok
 * @property {string | null} error
 * @property {string | null} result_json
 * @property {number} duration_ms
 * @property {number} tool_calls
 * @property {number} send_calls
 */

/** The result payload never exceeds this, whatever the manifest allowed. */
const RESULT_STORE_MAX_BYTES = 64 * 1024;

/**
 * Records one extension execution. The value must already be redacted by
 * the caller (the invoke path redacts before this point).
 * @param {import("better-sqlite3").Database} db
 * @param {{
 *   row: import("./registry.js").ExtensionRow,
 *   ok: boolean,
 *   error?: string,
 *   result: unknown,
 *   durationMs: number,
 *   toolCalls: number,
 *   sendCalls: number,
 *   actor?: string,
 *   nowMs?: number,
 * }} input
 * @returns {number} the new run id
 */
export function recordExtensionRun(db, input) {
	/** @type {string | null} */
	let resultJson = null;
	if (input.result !== undefined && input.result !== null) {
		try {
			const text = JSON.stringify(input.result) ?? "";
			resultJson =
				Buffer.byteLength(text) <= RESULT_STORE_MAX_BYTES
					? text
					: JSON.stringify({
							truncated: true,
							bytes: text.length,
							preview: text.slice(0, RESULT_STORE_MAX_BYTES),
						});
		} catch {
			resultJson = null;
		}
	}
	const parsed = validateExtensionManifest(JSON.parse(input.row.manifest_json));
	const manifest = parsed.ok ? parsed.manifest : null;
	// the manifest budget can only lower the store cap, never raise it
	if (
		resultJson !== null &&
		manifest !== null &&
		Buffer.byteLength(resultJson) > manifest.budgets.max_output_bytes
	) {
		resultJson = JSON.stringify({
			truncated: true,
			limit: manifest.budgets.max_output_bytes,
		});
	}
	const info = db
		.prepare(
			`INSERT INTO extension_run (
				 ts_ms, extension_id, version, bundle_hash, actor, ok, error,
				 result_json, duration_ms, tool_calls, send_calls
			 ) VALUES (
				 @tsMs, @extensionId, @version, @bundleHash, @actor, @ok, @error,
				 @resultJson, @durationMs, @toolCalls, @sendCalls
			 )`,
		)
		.run({
			tsMs: input.nowMs ?? Date.now(),
			extensionId: input.row.id,
			version: input.row.version,
			bundleHash: input.row.bundle_hash,
			actor: input.actor ?? "agent",
			ok: input.ok ? 1 : 0,
			error: input.error ?? null,
			resultJson,
			durationMs: input.durationMs,
			toolCalls: input.toolCalls,
			sendCalls: input.sendCalls,
		});
	return Number(info.lastInsertRowid);
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {number} id
 * @returns {ExtensionRunRow | undefined}
 */
export function getExtensionRun(db, id) {
	return /** @type {ExtensionRunRow | undefined} */ (
		db.prepare("SELECT * FROM extension_run WHERE id = ?").get(id)
	);
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {{ limit?: number, extensionId?: string }} [opts]
 * @returns {ExtensionRunRow[]}
 */
export function listExtensionRuns(db, opts = {}) {
	const where =
		opts.extensionId === undefined ? "" : "WHERE extension_id = @extensionId";
	return /** @type {ExtensionRunRow[]} */ (
		db
			.prepare(
				`SELECT * FROM extension_run ${where}
				 ORDER BY id DESC LIMIT @limit`,
			)
			.all({
				extensionId: opts.extensionId ?? null,
				limit: opts.limit ?? 100,
			})
	);
}

/**
 * The case-timeline metadata for an `extension_run` evidence link: identity
 * + outcome + a short redacted summary, never the full result payload.
 * @param {import("better-sqlite3").Database} db
 * @param {number} id
 */
export function extensionRunMetadata(db, id) {
	const row = getExtensionRun(db, id);
	if (row === undefined) return undefined;
	/** @type {unknown} */
	let summary = null;
	try {
		const parsed = /** @type {Record<string, unknown> | null} */ (
			row.result_json === null ? null : JSON.parse(row.result_json)
		);
		if (
			typeof parsed === "object" &&
			parsed !== null &&
			!Array.isArray(parsed)
		) {
			summary = Object.keys(parsed).slice(0, 8);
		} else if (parsed !== null) {
			summary = "value";
		}
	} catch {
		summary = null;
	}
	return {
		id: row.id,
		ts_ms: row.ts_ms,
		extension_id: row.extension_id,
		version: row.version,
		ok: row.ok === 1,
		duration_ms: row.duration_ms,
		tool_calls: row.tool_calls,
		send_calls: row.send_calls,
		result_keys: summary,
	};
}
