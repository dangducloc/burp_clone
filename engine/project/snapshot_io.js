// Shared helpers for the project snapshot files.
//
// A snapshot is one self-contained SQLite file: the live database is
// `VACUUM INTO` a clean copy and every referenced blob file (large
// request/response bodies) is inlined into a `_export_blob` table. The
// export, restore and merge paths all need to recognise such a file.

import Database from "better-sqlite3";
import { readSnapshotManifest } from "./snapshot_policy.js";

/**
 * @param {import("better-sqlite3").Database} d
 * @param {string} sql
 * @returns {number}
 */
export function countOf(d, sql) {
	const row = /** @type {{ n: number }} */ (d.prepare(sql).get());
	return row.n;
}

/**
 * Opens a snapshot read-only and verifies it is a burpclone export.
 * @param {string} snapshotPath
 * @returns {import("better-sqlite3").Database}
 */
export function openSnapshot(snapshotPath) {
	let snap;
	try {
		snap = new Database(snapshotPath, { readonly: true });
		if (
			countOf(
				snap,
				"SELECT COUNT(*) AS n FROM sqlite_master WHERE name = '_export_blob'",
			) !== 1
		) {
			throw new Error("missing _export_blob");
		}
		countOf(snap, "SELECT COUNT(*) AS n FROM flow");
		readSnapshotManifest(snap);
		return snap;
	} catch (err) {
		snap?.close();
		if (
			err instanceof Error &&
			/not a burpclone|unsupported project snapshot|malformed project snapshot/.test(
				err.message,
			)
		) {
			throw err;
		}
		throw new Error(`not a burpclone project snapshot: ${snapshotPath}`);
	}
}
