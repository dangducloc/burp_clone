// Database maintenance: search-index compaction, WAL checkpointing, vacuum
// and retention pruning.
//
// None of this belongs on the hot path — the batched writer must stay fast.
// The cheap parts (FTS optimize + WAL checkpoint) run on a timer while the
// engine is idle; the expensive ones (VACUUM) run from the offline CLI
// (`bc project compact`), because VACUUM takes an exclusive lock and needs
// room for a second copy of the database file.

/**
 * Merges the FTS5 segment list into one. Without it the index keeps every
 * historical segment: a project with a few hundred flows grew a 16 MB
 * `flow_fts_data` b-tree that `optimize` shrinks to a few hundred KB.
 * @param {import("better-sqlite3").Database} db
 * @returns {boolean} true when the index was optimized
 */
export function optimizeSearchIndex(db) {
	try {
		db.exec("INSERT INTO flow_fts(flow_fts) VALUES('optimize')");
		return true;
	} catch {
		// a database without the FTS table (a partial migration set in tests)
		// simply has nothing to optimize
		return false;
	}
}

/**
 * Checkpoints the write-ahead log back into the database file and truncates
 * it. A crashed engine leaves a WAL of tens of megabytes behind; this folds
 * it back in and keeps the file from growing without bound.
 *
 * `PRAGMA wal_checkpoint` answers with one row of three columns
 * (busy, log, checkpointed) — better-sqlite3 hands them over as an object.
 * @param {import("better-sqlite3").Database} db
 * @returns {{ busy: number, walPages: number, checkpointed: number }}
 */
export function checkpointWal(db) {
	/** @type {{ busy: number, walPages: number, checkpointed: number }} */
	const empty = { busy: 0, walPages: 0, checkpointed: 0 };
	/** @type {unknown} */
	const result = db.pragma("wal_checkpoint(TRUNCATE)");
	const row = Array.isArray(result) ? result[0] : result;
	if (row === null || typeof row !== "object") return empty;
	const record = /** @type {Record<string, unknown>} */ (row);
	return {
		busy: Number(record.busy ?? 0),
		walPages: Number(record.log ?? 0),
		checkpointed: Number(record.checkpointed ?? 0),
	};
}

/**
 * Full compaction: merge the search index, fold the WAL back in and rewrite
 * the database file without its free pages. This is the offline operation
 * that turns a bloated project file back into its real size.
 * @param {import("better-sqlite3").Database} db
 * @returns {{ optimized: boolean, freedPages: number }}
 */
export function compactDatabase(db) {
	const optimized = optimizeSearchIndex(db);
	const before = Number(db.pragma("page_count", { simple: true }));
	checkpointWal(db);
	// VACUUM cannot run inside a transaction — better-sqlite3's exec is
	// autocommit, so this is fine
	db.exec("VACUUM");
	const after = Number(db.pragma("page_count", { simple: true }));
	return {
		optimized,
		freedPages: Math.max(0, before - after),
	};
}

/**
 * Tables whose `flow_id` is `ON DELETE SET NULL`: deleting a flow leaves
 * the row behind, unlinkable. Only those with a `ts_ms` column can be
 * pruned by age.
 */
const SET_NULL_TABLES = [
	"conn_event",
	"browser_event",
	"dom_sink_event",
	"intruder_result",
	"oast_interaction",
];

/**
 * Deletes event rows that can no longer be attached to a flow (their flow
 * was deleted) and are older than the cutoff. The audit log is deliberately
 * left alone: it is append-only by schema and belongs to the session that
 * produced it.
 * @param {import("better-sqlite3").Database} db
 * @param {{ beforeMs: number }} opts - cutoff as epoch milliseconds
 * @returns {{ table: string, deleted: number }[]} per-table deletion counts
 */
export function pruneOrphanEvents(db, opts) {
	/** @type {{ table: string, deleted: number }[]} */
	const results = [];
	for (const table of SET_NULL_TABLES) {
		if (!hasColumns(db, table, ["flow_id", "ts_ms"])) continue;
		const info = db
			.prepare(
				`DELETE FROM ${table} WHERE flow_id IS NULL AND ts_ms < @beforeMs`,
			)
			.run({ beforeMs: opts.beforeMs });
		if (info.changes > 0) {
			results.push({ table, deleted: Number(info.changes) });
		}
	}
	return results;
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {string} table
 * @param {string[]} columns
 * @returns {boolean}
 */
function hasColumns(db, table, columns) {
	/** @type {{ name: string }[]} */
	let rows;
	try {
		rows = /** @type {{ name: string }[]} */ (
			db.prepare(`PRAGMA table_info(${table})`).all()
		);
	} catch {
		return false;
	}
	const names = new Set(rows.map((r) => r.name));
	return columns.every((c) => names.has(c));
}
