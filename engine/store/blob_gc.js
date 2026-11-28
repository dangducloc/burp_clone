// Blob garbage collection.
//
// Bodies over 256 KiB live in content-addressed files next to the project
// database. Deleting a flow drops its row but not the file — the file stays
// until a GC pass removes it (ADR-3 left that pass for later; this is it).
//
// The collector is offline by design: it deletes files, so it must not run
// while the engine is writing bodies into the same directory.

import { readdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";

/** Blob file names are the sha256 hex of the body plus `.blob`. */
const BLOB_NAME = /^[0-9a-f]{64}\.blob$/;

/** Temporary snapshot files the export/import paths create. */
const TEMP_SNAPSHOT_NAMES = [
	/^burpclone-project-.*\.sqlite$/,
	/^import-\d+\.sqlite$/,
	/^export-.*\.sqlite$/,
];

/**
 * Every blob reference the project still points at.
 * @param {import("better-sqlite3").Database} db
 * @returns {Set<string>} sha256 hex refs
 */
export function referencedBlobRefs(db) {
	/** @type {{ ref: string | null }[]} */
	const rows = /** @type {{ ref: string | null }[]} */ (
		db
			.prepare(
				`SELECT req_body_ref AS ref FROM flow WHERE req_body_ref IS NOT NULL
				 UNION SELECT res_body_ref AS ref FROM flow WHERE res_body_ref IS NOT NULL`,
			)
			.all()
	);
	const refs = new Set(rows.map((r) => r.ref).filter((r) => r !== null));
	// a parked POC keeps its own body (ADR-24) — the table is missing in a
	// database built from a partial migration set
	const hasPocs = db
		.prepare(
			"SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'repeater_poc'",
		)
		.get();
	if (hasPocs !== undefined) {
		/** @type {{ ref: string | null }[]} */
		const pocRows = /** @type {{ ref: string | null }[]} */ (
			db
				.prepare(
					"SELECT req_body_ref AS ref FROM repeater_poc WHERE req_body_ref IS NOT NULL",
				)
				.all()
		);
		for (const row of pocRows) {
			if (row.ref !== null) refs.add(row.ref);
		}
	}
	return refs;
}

/**
 * Deletes blob files that no flow references any more.
 *
 * Run with the engine stopped: a body written while the collector walks the
 * directory could be deleted before its row is committed.
 * @param {import("better-sqlite3").Database} db
 * @param {import("./blobs.js").BlobStore} blobStore
 * @param {{ dryRun?: boolean }} [opts]
 * @returns {{ removed: number, bytes: number, kept: number }}
 */
export function collectBlobGarbage(db, blobStore, opts = {}) {
	const dryRun = opts.dryRun === true;
	const referenced = referencedBlobRefs(db);
	let removed = 0;
	let bytes = 0;
	let kept = 0;
	for (const name of readdirSync(blobStore.dir)) {
		if (!BLOB_NAME.test(name)) continue;
		const ref = name.slice(0, -".blob".length);
		if (referenced.has(ref)) {
			kept += 1;
			continue;
		}
		const path = join(blobStore.dir, name);
		const size = statSync(path).size;
		if (!dryRun) unlinkSync(path);
		removed += 1;
		bytes += size;
	}
	return { removed, bytes, kept };
}

/**
 * Removes leftover snapshot/temp files (an aborted export, an interrupted
 * project import) that are old enough to be safe to delete.
 * @param {string} dir - the temp directory to sweep
 * @param {{ maxAgeMs?: number, dryRun?: boolean }} [opts]
 * @returns {{ removed: number, bytes: number }}
 */
export function collectStaleTempFiles(dir, opts = {}) {
	const maxAgeMs = opts.maxAgeMs ?? 60 * 60 * 1000;
	const dryRun = opts.dryRun === true;
	const now = Date.now();
	let removed = 0;
	let bytes = 0;
	let names;
	try {
		names = readdirSync(dir);
	} catch {
		return { removed: 0, bytes: 0 };
	}
	for (const name of names) {
		if (!TEMP_SNAPSHOT_NAMES.some((re) => re.test(name))) continue;
		const path = join(dir, name);
		let size = 0;
		let mtime = 0;
		try {
			const stat = statSync(path);
			size = stat.size;
			mtime = stat.mtimeMs;
		} catch {
			continue;
		}
		if (now - mtime < maxAgeMs) continue;
		if (!dryRun) {
			try {
				unlinkSync(path);
			} catch {
				continue;
			}
		}
		removed += 1;
		bytes += size;
	}
	return { removed, bytes };
}
