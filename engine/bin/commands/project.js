// `bc project save|restore` — offline snapshot export/import (extracted from bc.js).
import {
	exportProjectSnapshot,
	restoreProjectSnapshot,
	snapshotFilename,
} from "../../project/snapshot.js";
import { openDb } from "../../store/repo.js";
import { blobDirFor, firstPositional, flagValue, usage } from "../cli.js";

/**
 * The project subcommands: offline save/restore of the whole project
 * (flows, text, findings, macros, audit — plus the blob bodies inlined
 * into the snapshot file). Run with the engine stopped: a live writer
 * could produce a torn snapshot.
 * @param {string[]} argv
 */
export function projectCommand(argv) {
	const sub = argv[1];
	const dbPath = flagValue(argv, "--db") ?? "data/proxy.sqlite";
	const blobDir = blobDirFor(dbPath);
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
	usage();
	process.exitCode = 1;
}
