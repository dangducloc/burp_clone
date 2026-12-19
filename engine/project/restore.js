// Project restore (Burp-style "open project file").
//
// The snapshot is installed by copying it over the project database — but a
// copy alone is not enough: a crashed (or still running) engine leaves a
// write-ahead log next to the database file, and SQLite replays that WAL
// over whatever file sits at the database path. The restore would report
// success while the project kept its previous data, so the WAL is folded in
// and removed first.

import { copyFileSync, existsSync, rmSync, statSync } from "node:fs";
import Database from "better-sqlite3";
import { BlobStore } from "../store/blobs.js";
import { checkpointWal } from "../store/maintenance.js";
import { countOf, openSnapshot } from "./snapshot_io.js";

/**
 * Makes the target database safe to overwrite.
 *
 * So: fold the WAL into the database file, close it cleanly (a clean close
 * removes the -wal/-shm files) and refuse to continue when another process
 * is still attached to the database.
 *
 * @param {string} dbPath - the project database path to replace
 */
function prepareTargetDatabase(dbPath) {
	if (!existsSync(dbPath)) {
		// no database yet: leftover side files carry nothing worth keeping
		for (const suffix of ["-wal", "-shm"]) {
			rmSync(`${dbPath}${suffix}`, { force: true });
		}
		return;
	}
	const db = new Database(dbPath);
	try {
		if (checkpointWal(db).busy !== 0) {
			throw new Error(
				"the project database is locked by another process — stop the engine before restoring",
			);
		}
	} finally {
		db.close();
	}
	// A clean close removes the WAL files. The shared-memory index (-shm)
	// only disappears together with the last connection, so its presence
	// means another process is still attached to the database: deleting its
	// WAL would corrupt that process's view, so the restore stops here.
	if (existsSync(`${dbPath}-shm`)) {
		throw new Error(
			"the project database is in use by another process — stop the engine before restoring",
		);
	}
	const walPath = `${dbPath}-wal`;
	if (existsSync(walPath)) {
		const size = statSync(walPath).size;
		if (size > 0) {
			throw new Error(
				`the project database is in use (${walPath} still holds ${size} bytes) — stop the engine before restoring`,
			);
		}
		rmSync(walPath, { force: true });
	}
}

/**
 * Restores a snapshot over the project database (offline). The snapshot's
 * inlined blobs are materialized back into `blobDir` and the `_export_blob`
 * table is dropped from the installed database.
 *
 * @param {string} snapshotPath - file produced by exportProjectSnapshot
 * @param {string} dbPath - the project database path to replace
 * @param {string} blobDir - the blob directory to (re)populate
 * @returns {{ flows: number, blobs: number }}
 */
export function restoreProjectSnapshot(snapshotPath, dbPath, blobDir) {
	const probe = openSnapshot(snapshotPath);
	const expectedFlows = countOf(probe, "SELECT COUNT(*) AS n FROM flow");
	probe.close();

	prepareTargetDatabase(dbPath);

	copyFileSync(snapshotPath, dbPath);
	const store = new BlobStore(blobDir);
	const db = new Database(dbPath);
	try {
		const rows = /** @type {{ ref: string, data: Buffer }[]} */ (
			db.prepare("SELECT ref, data FROM _export_blob").all()
		);
		const writeAll = db.transaction(() => {
			for (const row of rows) {
				store.write(row.data);
			}
			db.exec("DROP TABLE _export_blob");
			db.exec("DROP TABLE IF EXISTS _export_manifest");
			// Stage 1.4: the freeze is operator runtime state, not evidence —
			// a restored project starts unfrozen. An old snapshot may not even
			// have the table (migrations run on the next open).
			if (
				db
					.prepare(
						"SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'control_freeze'",
					)
					.get() !== undefined
			) {
				db.exec("DELETE FROM control_freeze");
			}
		});
		writeAll();
		const flows = countOf(db, "SELECT COUNT(*) AS n FROM flow");
		if (flows !== expectedFlows) {
			throw new Error(
				`restore verification failed: expected ${expectedFlows} flows, found ${flows}`,
			);
		}
		// fold the WAL back in: the installed project is one self-contained file
		checkpointWal(db);
		const stats = {
			flows,
			blobs: rows.length,
		};
		return stats;
	} finally {
		db.close();
	}
}
