// `bc project save|restore|compact|gc|prune` — offline snapshot export/import
// and project maintenance (extracted from bc.js).
import { restoreProjectSnapshot } from "../../project/restore.js";
import {
	exportProjectSnapshot,
	snapshotFilename,
} from "../../project/snapshot.js";
import {
	collectBlobGarbage,
	collectStaleTempFiles,
} from "../../store/blob_gc.js";
import { BlobStore } from "../../store/blobs.js";
import { compactDatabase, pruneOrphanEvents } from "../../store/maintenance.js";
import { openDb } from "../../store/repo.js";
import {
	blobDirFor,
	firstPositional,
	flagValue,
	tempDirFor,
	usage,
} from "../cli.js";

/**
 * The project subcommands: offline save/restore of the whole project
 * (flows, text, findings, macros, audit — plus the blob bodies inlined
 * into the snapshot file) and the maintenance passes that keep the project
 * file and the blob directory from growing without bound. Run with the
 * engine stopped: a live writer could produce a torn snapshot.
 * @param {string[]} argv
 */
export function projectCommand(argv) {
	const sub = argv[1];
	const dbPath = flagValue(argv, "--db") ?? "data/proxy.sqlite";
	const blobDir = blobDirFor(dbPath);
	const tempDir = tempDirFor(dbPath);
	if (sub === "save") {
		const out = flagValue(argv, "-o") ?? snapshotFilename();
		const db = openDb(dbPath);
		const stats = exportProjectSnapshot(db, blobDir, out);
		db.close();
		console.log(
			`snapshot : ${out} (${stats.flows} flows, ${stats.blobs} blob bodies)`,
		);
		return;
	}
	if (sub === "restore") {
		const file = firstPositional(argv.slice(2));
		if (file === undefined) {
			usage();
			process.exitCode = 1;
			return;
		}
		const stats = restoreProjectSnapshot(file, dbPath, blobDir);
		console.log(
			`restored : ${stats.flows} flows, ${stats.blobs} blob bodies -> ${dbPath}`,
		);
		return;
	}
	if (sub === "compact") {
		const db = openDb(dbPath);
		try {
			const before = Number(db.pragma("page_count", { simple: true }));
			const result = compactDatabase(db);
			const after = Number(db.pragma("page_count", { simple: true }));
			console.log(
				`compacted: ${before} -> ${after} pages (${before - after} freed)`,
			);
			if (!result.optimized) {
				console.log("search index: nothing to optimize");
			}
		} finally {
			db.close();
		}
		return;
	}
	if (sub === "gc") {
		const dryRun = argv.includes("--dry-run");
		const db = openDb(dbPath);
		const store = new BlobStore(blobDir);
		try {
			const blobs = collectBlobGarbage(db, store, { dryRun });
			const temp = collectStaleTempFiles(tempDir, { dryRun });
			// exports written before the temp directory existed live in the
			// blob directory — sweep them too
			const legacy = collectStaleTempFiles(blobDir, { dryRun });
			const bytes = blobs.bytes + temp.bytes + legacy.bytes;
			const removed = blobs.removed + temp.removed + legacy.removed;
			console.log(
				`gc       : ${dryRun ? "would remove" : "removed"} ${removed} file(s), ${bytes} bytes ` +
					`(${blobs.removed} orphan blob(s), ${blobs.kept} blob(s) still referenced)`,
			);
		} finally {
			db.close();
		}
		return;
	}
	if (sub === "prune") {
		const days = Number(flagValue(argv, "--older-than") ?? 30);
		if (!Number.isFinite(days) || days <= 0) {
			console.log("prune    : --older-than expects a number of days");
			process.exitCode = 1;
			return;
		}
		const beforeMs = Date.now() - days * 24 * 60 * 60 * 1000;
		const db = openDb(dbPath);
		try {
			const results = pruneOrphanEvents(db, { beforeMs });
			if (results.length === 0) {
				console.log(`pruned   : no event rows older than ${days} days`);
				return;
			}
			for (const r of results) {
				console.log(`pruned   : ${r.table} ${r.deleted} row(s)`);
			}
		} finally {
			db.close();
		}
		return;
	}
	usage();
	process.exitCode = 1;
}
