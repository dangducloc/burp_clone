// `bc bundle` — the deliverable surface (Phase 3 Stage 7).
//
// export: build the offline evidence bundle (report + redacted cases + POC
// templates + manifest) straight from the project database — the engine does
// not need to be running (the same trust boundary as `bc project save`).
// verify: recompute the file hashes and check the Ed25519 signature offline.
// The signing key is the operator's (never in the bundle); without one the
// manifest is explicitly labelled integrity-only.
import { existsSync, readFileSync, statSync } from "node:fs";
import {
	buildEvidenceBundle,
	publicKeyFingerprint,
	verifyBundle,
	writeBundle,
} from "../../report/bundle.js";
import { BlobStore } from "../../store/blobs.js";
import { openDb } from "../../store/repo.js";
import { blobDirFor, firstPositional, flagValue } from "../cli.js";

const USAGE = `usage: bc bundle <command>
  export -o <dir>      build the offline evidence bundle from the project
      [--db data/proxy.sqlite] [--cases 1,2] [--key signing-key.pem]
                       the key stays on the operator's disk; without it the
                       manifest is labelled integrity-only (hashes, no
                       signature). A detected secret shape refuses the export.
  verify <dir>         recompute file hashes and verify the signature offline
                       (or report the integrity-only label)`;

/** @param {string[]} argv */
function projectDb(argv) {
	const dbPath = flagValue(argv, "--db") ?? "data/proxy.sqlite";
	if (!existsSync(dbPath)) {
		console.error(`bundle: project database not found: ${dbPath}`);
		process.exitCode = 2;
		return null;
	}
	return dbPath;
}

/** @param {string[]} argv */
export async function bundleCommand(argv) {
	const action = argv[1];
	if (action === "export") {
		const out = flagValue(argv, "-o");
		if (out === undefined) {
			console.error("bundle: export requires -o <dir>");
			process.exitCode = 1;
			return;
		}
		if (existsSync(out) && statSync(out).isDirectory() === false) {
			console.error(`bundle: -o must be a directory: ${out}`);
			process.exitCode = 1;
			return;
		}
		const dbPath = projectDb(argv);
		if (dbPath === null) return;
		const db = openDb(dbPath);
		const blobStore = new BlobStore(blobDirFor(dbPath));
		const keyPath = flagValue(argv, "--key");
		const signingKeyPem =
			keyPath === undefined ? undefined : readFileSync(keyPath, "utf8");
		const casesRaw = flagValue(argv, "--cases");
		const caseIds =
			casesRaw === undefined
				? undefined
				: casesRaw.split(",").map((entry) => Number(entry.trim()));
		try {
			const { files } = buildEvidenceBundle(db, blobStore, {
				...(caseIds === undefined ? {} : { caseIds }),
				...(signingKeyPem === undefined ? {} : { signingKeyPem }),
			});
			const written = writeBundle(out, files);
			console.log(
				`bundle written to ${out} (${written.paths.length} files, ${written.integrity_only ? "integrity-only" : "signed"} manifest)`,
			);
			if (signingKeyPem !== undefined)
				console.log(
					`signing key fingerprint: ${publicKeyFingerprint(signingKeyPem)}`,
				);
			console.log(`verify offline: node engine/bin/bc.js bundle verify ${out}`);
		} catch (error) {
			console.error(
				`bundle: ${error instanceof Error ? error.message : String(error)}`,
			);
			process.exitCode = 1;
		} finally {
			db.close();
		}
		return;
	}

	if (action === "verify") {
		const dir = firstPositional(argv.slice(2));
		if (dir === undefined) {
			console.error("bundle: verify requires a bundle directory");
			process.exitCode = 1;
			return;
		}
		const result = verifyBundle(dir);
		for (const checked of result.checked) console.log(`ok: ${checked}`);
		if (result.integrity_only)
			console.log("manifest: integrity-only (hashes, no signature)");
		if (result.valid) {
			console.log(
				`bundle verify: PASS (${result.checked.length} file hashes${result.integrity_only ? "" : " + signature"})`,
			);
		} else {
			for (const problem of result.problems) console.error(`FAIL: ${problem}`);
			console.error("bundle verify: FAIL");
			process.exitCode = 1;
		}
		return;
	}

	console.log(USAGE);
	if (action !== undefined) process.exitCode = 1;
}
