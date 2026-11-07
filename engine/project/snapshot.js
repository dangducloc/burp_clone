/**
 * Project export (Burp-style "save state to disk").
 *
 * A project snapshot is one self-contained SQLite file: the live database
 * is `VACUUM INTO` a clean copy and every referenced blob file (large
 * request/response bodies) is inlined into a `_export_blob` table, so a
 * single file carries flows, text, findings, macros, jobs, audit — plus
 * the bodies. Restore moves the blobs back out to the blob directory and
 * installs the file as the project database.
 *
 * Restoring over a running engine's database is not supported: the
 * REST/UI path only exports; restore is an offline CLI operation
 * (`bc project restore`).
 */

import { copyFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { BlobStore } from "../store/blobs.js";

/**
 * @param {import("better-sqlite3").Database} d
 * @param {string} sql
 * @returns {number}
 */
function countOf(d, sql) {
	const row = /** @type {{ n: number }} */ (d.prepare(sql).get());
	return row.n;
}

/**
 * Writes a self-contained snapshot of the project to `outPath`.
 * The live database is only read (`VACUUM INTO`), never locked long.
 *
 * @param {import("better-sqlite3").Database} db - the live project database
 * @param {string} blobDir - the live blob directory (bodies over 256 KB)
 * @param {string} outPath - must not exist
 * @returns {{ flows: number, blobs: number }}
 */
export function exportProjectSnapshot(db, blobDir, outPath) {
	// fails when outPath exists — the caller owns the overwrite policy
	db.prepare("VACUUM INTO ?").run(outPath);
	const snap = new Database(outPath);
	try {
		snap.exec(
			"CREATE TABLE IF NOT EXISTS _export_blob (ref TEXT PRIMARY KEY, data BLOB NOT NULL) WITHOUT ROWID",
		);
		const store = new BlobStore(blobDir);
		const refRows = /** @type {{ ref: string }[]} */ (
			snap
				.prepare(
					"SELECT DISTINCT ref FROM (SELECT req_body_ref AS ref FROM flow WHERE req_body_ref IS NOT NULL UNION SELECT res_body_ref FROM flow WHERE res_body_ref IS NOT NULL)",
				)
				.all()
		);
		const insert = snap.prepare(
			"INSERT INTO _export_blob (ref, data) VALUES (?, ?)",
		);
		const writeAll = snap.transaction(() => {
			for (const { ref } of refRows) {
				const data = store.read(ref);
				if (data === null) {
					// the body was captured before this blob dir existed — the
					// flow row survives with its truncated flag; nothing to do
					continue;
				}
				insert.run(ref, data);
			}
		});
		writeAll();
		const stats = {
			flows: countOf(snap, "SELECT COUNT(*) AS n FROM flow"),
			blobs: countOf(snap, "SELECT COUNT(*) AS n FROM _export_blob"),
		};
		return stats;
	} finally {
		snap.close();
	}
}

/**
 * Installs a snapshot as the project database and materializes its
 * inlined blobs into `blobDir`. Run with the engine stopped.
 *
 * @param {string} snapshotPath - file produced by exportProjectSnapshot
 * @param {string} dbPath - the project database path to replace
 * @param {string} blobDir - the blob directory to (re)populate
 * @returns {{ flows: number, blobs: number }}
 */
export function restoreProjectSnapshot(snapshotPath, dbPath, blobDir) {
	// sanity: refuse files that are not burpclone snapshots
	const probe = new Database(snapshotPath, { readonly: true });
	try {
		const hasExportTable =
			countOf(
				probe,
				"SELECT COUNT(*) AS n FROM sqlite_master WHERE name = '_export_blob'",
			) === 1;
		if (!hasExportTable) {
			throw new Error("missing _export_blob");
		}
		countOf(probe, "SELECT COUNT(*) AS n FROM flow");
	} catch (err) {
		if (err instanceof Error && /not a burpclone/.test(err.message)) throw err;
		throw new Error(`not a burpclone project snapshot: ${snapshotPath}`);
	} finally {
		probe.close();
	}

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
		});
		writeAll();
		const stats = {
			flows: countOf(db, "SELECT COUNT(*) AS n FROM flow"),
			blobs: rows.length,
		};
		return stats;
	} finally {
		db.close();
	}
}

/** Snapshot filename for a timestamp. */
export function snapshotFilename(now = Date.now()) {
	return `burpclone-project-${new Date(now)
		.toISOString()
		.replace(/[:.]/g, "-")}.sqlite`;
}

/**
 * Removes the temp export file (the REST layer streams it to the client).
 * @param {string} path
 */
export function removeTempFile(path) {
	rmSync(path, { force: true });
}

/**
 * Default temp location next to the blob dir.
 * @param {string} blobDir
 * @param {string} name
 */
export function tempSnapshotPath(blobDir, name) {
	return join(blobDir, name);
}
