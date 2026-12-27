// The extension registry: install / list / enable / disable / remove.
//
// The registry is operator state (PLAN.phase4.md I-35): every mutation in
// this module is meant to be called from the operator CLI/REST surface
// (Stage 4.1.1), which owns the audit entries. There is deliberately no MCP
// path here. `enable` re-verifies the managed bundle hash before flipping
// the flag — a tampered or replaced bundle refuses enable (I-37).

import {
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join, resolve, sep } from "node:path";
import { canonicalSha256 } from "../cases/canonical.js";
import { validateExtensionManifest } from "./manifest.js";
import {
	bundleHash,
	computeFileHashes,
	EXTENSION_SIGNATURE_NAME,
	readBundleFiles,
	verifyExtensionBundle,
} from "./signing.js";

/**
 * @typedef {Object} ExtensionRow
 * @property {string} id
 * @property {string} name
 * @property {string} version
 * @property {string} manifest_json
 * @property {string} manifest_hash
 * @property {string} bundle_dir
 * @property {string} bundle_hash
 * @property {"verified" | "unsigned-dev"} signature_status
 * @property {string | null} key_fingerprint
 * @property {0 | 1} enabled
 * @property {number} installed_ms
 * @property {string} installed_by
 * @property {string} note
 */

/** @param {string} extensionsDir @param {string} id @param {string} version */
function managedDirFor(extensionsDir, id, version) {
	return join(extensionsDir, `${id}-${version}`);
}

/**
 * Installs an extension from a bundle directory. The bundle's files are
 * copied into a engine-managed directory under `extensionsDir`, so the
 * source location can change or disappear after install without affecting
 * what `enable` re-verifies.
 * @param {import("better-sqlite3").Database} db
 * @param {{
 *   bundleDir: string,
 *   extensionsDir: string,
 *   installedBy?: string,
 *   note?: string,
 *   allowUnsigned?: boolean,
 *   nowMs?: number,
 * }} input
 * @returns {ExtensionRow}
 */
export function installExtensionFromBundle(db, input) {
	const allowUnsigned = input.allowUnsigned === true;
	const check = verifyExtensionBundle(input.bundleDir);
	if (check.manifest === null || check.problems.length > 0) {
		throw new Error(
			`extension-install-refused: ${check.problems.join("; ") || "bundle unreadable"}`,
		);
	}
	const parsed = validateExtensionManifest(check.manifest);
	if (!parsed.ok) {
		throw new Error(
			`extension-install-refused: manifest invalid — ${parsed.errors.join("; ")}`,
		);
	}
	const manifest = parsed.manifest;
	if (check.signature_status !== "verified") {
		if (!allowUnsigned) {
			throw new Error(
				"extension-install-refused: bundle is not signed (pass the explicit unsigned-dev flag to accept an audited unsigned install)",
			);
		}
		if (check.problems.length > 0) {
			// unsigned + broken integrity is still broken
			throw new Error(
				`extension-install-refused: ${check.problems.join("; ")}`,
			);
		}
	}
	const existing = /** @type {ExtensionRow | undefined} */ (
		db.prepare("SELECT * FROM extension WHERE id = ?").get(manifest.id)
	);
	if (existing !== undefined) {
		throw new Error(
			`extension-install-refused: id "${manifest.id}" is already installed (${existing.version}) — remove it first`,
		);
	}

	// copy into the managed directory, then re-verify the copy byte-for-byte;
	// signature.json travels too so `enable` can re-run the full verification
	const managedDir = managedDirFor(
		input.extensionsDir,
		manifest.id,
		manifest.version,
	);
	const source = readBundleFiles(input.bundleDir);
	mkdirSync(managedDir, { recursive: true });
	for (const path of Object.keys(source).sort()) {
		const target = join(managedDir, ...path.split("/"));
		mkdirSync(join(target, ".."), { recursive: true });
		writeFileSync(
			target,
			/** @type {Buffer} */ (source[path] ?? Buffer.alloc(0)),
		);
	}
	const signaturePath = join(input.bundleDir, EXTENSION_SIGNATURE_NAME);
	if (existsSync(signaturePath)) {
		writeFileSync(
			join(managedDir, EXTENSION_SIGNATURE_NAME),
			readFileSync(signaturePath),
		);
	}
	const copied = readBundleFiles(managedDir);
	if (bundleHash(computeFileHashes(copied)) !== check.bundleHash) {
		throw new Error(
			"extension-install-refused: managed copy does not match the verified bundle",
		);
	}

	const row = /** @type {ExtensionRow} */ ({
		id: manifest.id,
		name: manifest.name,
		version: manifest.version,
		manifest_json: JSON.stringify(manifest),
		manifest_hash: canonicalSha256(manifest),
		bundle_dir: managedDir,
		bundle_hash: check.bundleHash,
		signature_status:
			check.signature_status === "verified" ? "verified" : "unsigned-dev",
		key_fingerprint: check.key_fingerprint,
		enabled: 0,
		installed_ms: input.nowMs ?? Date.now(),
		installed_by: input.installedBy ?? "operator",
		note: input.note ?? "",
	});
	db.prepare(
		`INSERT INTO extension (
			 id, name, version, manifest_json, manifest_hash, bundle_dir,
			 bundle_hash, signature_status, key_fingerprint, enabled,
			 installed_ms, installed_by, note
		 ) VALUES (
			 @id, @name, @version, @manifest_json, @manifest_hash, @bundle_dir,
			 @bundle_hash, @signature_status, @key_fingerprint, @enabled,
			 @installed_ms, @installed_by, @note
		 )`,
	).run(row);
	return row;
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {{ enabledOnly?: boolean }} [opts]
 * @returns {ExtensionRow[]}
 */
export function listExtensions(db, opts = {}) {
	const where = opts.enabledOnly === true ? "WHERE enabled = 1" : "";
	return /** @type {ExtensionRow[]} */ (
		db.prepare(`SELECT * FROM extension ${where} ORDER BY id`).all()
	);
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {string} id
 * @returns {ExtensionRow | undefined}
 */
export function getExtension(db, id) {
	return /** @type {ExtensionRow | undefined} */ (
		db.prepare("SELECT * FROM extension WHERE id = ?").get(id)
	);
}

/**
 * Enables an extension after re-verifying its managed bundle (I-37).
 * @param {import("better-sqlite3").Database} db
 * @param {string} id
 * @returns {ExtensionRow}
 */
export function enableExtension(db, id) {
	const row = /** @type {ExtensionRow | undefined} */ (
		db.prepare("SELECT * FROM extension WHERE id = ?").get(id)
	);
	if (row === undefined)
		throw new Error(`extension-enable-refused: unknown id "${id}"`);
	if (existsSync(row.bundle_dir)) {
		const check = verifyExtensionBundle(row.bundle_dir);
		const expectedStatus =
			row.signature_status === "verified" ? "verified" : "unsigned";
		if (
			check.problems.length > 0 ||
			check.bundleHash !== row.bundle_hash ||
			check.signature_status !== expectedStatus
		) {
			throw new Error(
				`extension-enable-refused: installed bundle no longer matches its install-time state — ${check.problems.join("; ") || check.signature_status}`,
			);
		}
	} else {
		throw new Error(
			`extension-enable-refused: managed bundle directory is missing (${row.bundle_dir})`,
		);
	}
	db.prepare("UPDATE extension SET enabled = 1 WHERE id = ?").run(id);
	return /** @type {ExtensionRow} */ (getExtension(db, id));
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {string} id
 * @returns {ExtensionRow}
 */
export function disableExtension(db, id) {
	const row = /** @type {ExtensionRow | undefined} */ (
		db.prepare("SELECT * FROM extension WHERE id = ?").get(id)
	);
	if (row === undefined) {
		throw new Error(`extension-disable-refused: unknown id "${id}"`);
	}
	db.prepare("UPDATE extension SET enabled = 0 WHERE id = ?").run(id);
	return /** @type {ExtensionRow} */ (getExtension(db, id));
}

/**
 * Removes an extension row and its managed bundle directory (only when the
 * directory really is the engine-managed one — never a path outside it).
 * @param {import("better-sqlite3").Database} db
 * @param {{ id: string, extensionsDir: string }} input
 * @returns {{ removed: boolean }}
 */
export function removeExtension(db, input) {
	const row = /** @type {ExtensionRow | undefined} */ (
		db.prepare("SELECT * FROM extension WHERE id = ?").get(input.id)
	);
	if (row === undefined) {
		throw new Error(`extension-remove-refused: unknown id "${input.id}"`);
	}
	db.prepare("DELETE FROM extension WHERE id = ?").run(input.id);
	const managedRoot = resolve(input.extensionsDir);
	const bundleDir = resolve(row.bundle_dir);
	if (
		bundleDir.startsWith(managedRoot + sep) &&
		bundleDir !== managedRoot &&
		existsSync(bundleDir)
	) {
		rmSync(bundleDir, { recursive: true, force: true });
	}
	return { removed: true };
}

/** Total installed count — cheap health/summary number for the API. */
/** @param {import("better-sqlite3").Database} db */
export function countExtensions(db) {
	const row = /** @type {{ n: number }} */ (
		db.prepare("SELECT COUNT(*) AS n FROM extension").get()
	);
	return row.n;
}
