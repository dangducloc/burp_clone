// Extension bundle format + Ed25519 signing, Phase 4.1 Stage 4.1.0.
//
//   manifest.json     the extension-manifest@1 document
//   <entry + assets>  the code files the manifest references
//   signature.json    Ed25519 over the canonical manifest + per-file hashes
//                     (the same envelope posture as the evidence bundle)
//
// A bundle without signature.json is "unsigned": install refuses it unless
// the operator passes the explicit dev flag, and the row is stored flagged
// (`unsigned-dev`). Hashes prove byte identity; the signature proves the
// operator's key produced the bundle — trust the embedded public key only
// after comparing its fingerprint out of band, exactly like report bundles.
import {
	createHash,
	createPrivateKey,
	createPublicKey,
	sign,
	verify,
} from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { canonicalJson } from "../cases/canonical.js";
import { publicKeyFingerprint } from "../report/bundle.js";

export const EXTENSION_MANIFEST_NAME = "manifest.json";
export const EXTENSION_SIGNATURE_NAME = "signature.json";
export const EXTENSION_BUNDLE_KIND = "burpclone-extension-bundle";

/** @param {Buffer | string} data */
function sha256Hex(data) {
	return createHash("sha256").update(data).digest("hex");
}

/**
 * Walks a bundle directory and reads every file except signature.json.
 * Paths are relative with forward slashes so hashes are OS-independent.
 * @param {string} dir
 * @param {string[]} [problems] collector
 * @param {string} [base]
 * @returns {Record<string, Buffer>}
 */
export function readBundleFiles(dir, problems = [], base = dir) {
	/** @type {Record<string, Buffer>} */
	const files = {};
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		const rel = relative(base, full).split(sep).join("/");
		if (entry.isDirectory()) {
			Object.assign(files, readBundleFiles(full, problems, base));
			continue;
		}
		if (rel === EXTENSION_SIGNATURE_NAME) continue;
		try {
			files[rel] = readFileSync(full);
		} catch (error) {
			problems.push(
				`${rel}: unreadable (${error instanceof Error ? error.message : String(error)})`,
			);
		}
	}
	return files;
}

/**
 * @param {Record<string, Buffer>} files
 * @returns {Record<string, string>} path → lowercase hex sha256
 */
export function computeFileHashes(files) {
	return Object.fromEntries(
		Object.keys(files)
			.sort()
			.map((path) => [path, sha256Hex(files[path] ?? Buffer.alloc(0))]),
	);
}

/**
 * The bundle hash: one digest over the sorted per-file hash map. Stored on
 * the registry row and recomputed by `enable` (I-37).
 * @param {Record<string, string>} fileHashes
 */
export function bundleHash(fileHashes) {
	return sha256Hex(Buffer.from(canonicalJson(fileHashes), "utf8"));
}

/**
 * @param {unknown} manifest
 * @param {Record<string, string>} fileHashes
 */
function signaturePayload(manifest, fileHashes) {
	return Buffer.from(
		canonicalJson({
			kind: EXTENSION_BUNDLE_KIND,
			manifest,
			files: fileHashes,
		}),
		"utf8",
	);
}

/**
 * Builds the signature.json contents for a verified bundle.
 * @param {unknown} manifest
 * @param {Record<string, string>} fileHashes
 * @param {string} signingKeyPem operator-held Ed25519 private key (never travels)
 */
export function buildExtensionSignature(manifest, fileHashes, signingKeyPem) {
	const signature = sign(
		null,
		signaturePayload(manifest, fileHashes),
		createPrivateKey(signingKeyPem),
	);
	return {
		kind: EXTENSION_BUNDLE_KIND,
		alg: "ed25519",
		key_fingerprint: publicKeyFingerprint(signingKeyPem),
		public_key_pem: createPublicKey(signingKeyPem)
			.export({ format: "pem", type: "spki" })
			.toString(),
		files: fileHashes,
		signature_b64: signature.toString("base64"),
	};
}

/**
 * Writes a complete bundle to disk. The canonical pack path an operator (or
 * a packaging script) uses before `bc extension install`.
 * @param {string} dir
 * @param {{ manifest: Record<string, unknown>, files: Record<string, Buffer | string>, signingKeyPem?: string }} input
 */
export function writeExtensionBundle(dir, { manifest, files, signingKeyPem }) {
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, EXTENSION_MANIFEST_NAME),
		`${JSON.stringify(manifest, null, "\t")}\n`,
		"utf8",
	);
	for (const path of Object.keys(files).sort()) {
		const full = join(dir, ...path.split("/"));
		mkdirSync(join(full, ".."), { recursive: true });
		const data = files[path];
		writeFileSync(
			full,
			/** @type {Buffer} */ (
				Buffer.isBuffer(data) ? data : Buffer.from(data ?? "", "utf8")
			),
		);
	}
	const read = readBundleFiles(dir);
	const fileHashes = computeFileHashes(read);
	if (signingKeyPem === undefined) return { fileHashes, signature: null };
	const signature = buildExtensionSignature(
		manifest,
		fileHashes,
		signingKeyPem,
	);
	writeFileSync(
		join(dir, EXTENSION_SIGNATURE_NAME),
		`${JSON.stringify(signature, null, "\t")}\n`,
		"utf8",
	);
	return { fileHashes, signature };
}

/**
 * Verifies a bundle directory: file hashes first, then the Ed25519
 * signature when one is present. Fails closed — every problem is listed.
 * @param {string} dir
 * @returns {{
 *   ok: boolean,
 *   manifest: unknown,
 *   fileHashes: Record<string, string>,
 *   bundleHash: string,
 *   signature_status: "verified" | "unsigned" | "invalid",
 *   key_fingerprint: string | null,
 *   problems: string[],
 * }}
 */
export function verifyExtensionBundle(dir) {
	/** @type {string[]} */
	const problems = [];
	/** @type {unknown} */
	let manifest = null;
	try {
		manifest = JSON.parse(
			readFileSync(join(dir, EXTENSION_MANIFEST_NAME), "utf8"),
		);
	} catch (error) {
		problems.push(
			`manifest unreadable: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	const files = readBundleFiles(dir, problems);
	const fileHashes = computeFileHashes(files);
	const hash = bundleHash(fileHashes);
	/** @type {"verified" | "unsigned" | "invalid"} */
	let signatureStatus = "unsigned";
	/** @type {string | null} */
	let keyFingerprint = null;
	let raw;
	try {
		raw = JSON.parse(readFileSync(join(dir, EXTENSION_SIGNATURE_NAME), "utf8"));
	} catch {
		raw = null;
	}
	if (raw === null) {
		if (problems.length === 0 && manifest !== null) {
			// no signature file: legitimately unsigned, the caller decides
		} else {
			signatureStatus = "invalid";
		}
	} else if (typeof raw !== "object" || raw === null) {
		signatureStatus = "invalid";
		problems.push("signature.json is not an object");
	} else {
		const signature = /** @type {Record<string, unknown>} */ (raw);
		signatureStatus = "invalid";
		if (signature.kind !== EXTENSION_BUNDLE_KIND) {
			problems.push("signature kind mismatch");
		}
		if (signature.alg !== "ed25519") problems.push("unknown signature alg");
		const declared = /** @type {Record<string, string> | undefined} */ (
			signature.files
		);
		if (declared === undefined || typeof declared !== "object") {
			problems.push("signature lists no files");
		} else {
			for (const path of Object.keys(declared).sort()) {
				if (fileHashes[path] !== declared[path]) {
					problems.push(`${path}: file hash mismatch`);
				}
			}
			for (const path of Object.keys(fileHashes).sort()) {
				if (declared[path] === undefined) {
					problems.push(`${path}: file not covered by the signature`);
				}
			}
		}
		try {
			const ok = verify(
				null,
				signaturePayload(manifest, fileHashes),
				createPublicKey(String(signature.public_key_pem ?? "")),
				Buffer.from(String(signature.signature_b64 ?? ""), "base64"),
			);
			if (!ok) {
				problems.push("signature does not verify against the embedded key");
			} else if (problems.length === 0) {
				signatureStatus = "verified";
				keyFingerprint = String(signature.key_fingerprint ?? "");
			}
		} catch (error) {
			problems.push(
				`signature check failed: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
	return {
		ok: signatureStatus === "verified" && problems.length === 0,
		manifest,
		fileHashes,
		bundleHash: hash,
		signature_status: signatureStatus,
		key_fingerprint: keyFingerprint,
		problems,
	};
}
