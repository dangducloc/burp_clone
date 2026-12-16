/**
 * A project snapshot is one self-contained SQLite file. `VACUUM INTO` copies
 * the database and referenced body blobs are inlined into `_export_blob`.
 * Offline restore preserves the complete database; live merge applies the
 * explicit policy in snapshot_policy.js.
 */

import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { BlobStore } from "../store/blobs.js";
import { countOf } from "./snapshot_io.js";
import { writeSnapshotManifest } from "./snapshot_policy.js";

export { mergeProjectSnapshot } from "./snapshot_merge.js";

/**
 * Writes a self-contained snapshot of the project to `outPath`.
 * The live database is only read (`VACUUM INTO`), never locked long.
 *
 * @param {import("better-sqlite3").Database} db - the live project database
 * @param {string} blobDir - the live blob directory (bodies over 256 KB)
 * @param {string} outPath - must not exist
 * @returns {{ flows: number, blobs: number, missing_blobs: number }}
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
					"SELECT DISTINCT ref FROM (SELECT req_body_ref AS ref FROM flow WHERE req_body_ref IS NOT NULL UNION SELECT res_body_ref FROM flow WHERE res_body_ref IS NOT NULL UNION SELECT req_body_ref FROM repeater_poc WHERE req_body_ref IS NOT NULL)",
				)
				.all()
		);
		const insert = snap.prepare(
			"INSERT INTO _export_blob (ref, data) VALUES (?, ?)",
		);
		/** @type {string[]} */
		const missingBlobs = [];
		const writeAll = snap.transaction(() => {
			for (const { ref } of refRows) {
				const data = store.read(ref);
				if (data === null) {
					// Keep the evidence gap visible instead of silently claiming a
					// complete export; flow truncation flags remain independent.
					missingBlobs.push(ref);
					continue;
				}
				insert.run(ref, data);
			}
			writeSnapshotManifest(snap, missingBlobs);
		});
		writeAll();
		return {
			flows: countOf(snap, "SELECT COUNT(*) AS n FROM flow"),
			blobs: countOf(snap, "SELECT COUNT(*) AS n FROM _export_blob"),
			missing_blobs: missingBlobs.length,
		};
	} finally {
		snap.close();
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
	mkdirSync(blobDir, { recursive: true });
	return join(blobDir, name);
}
