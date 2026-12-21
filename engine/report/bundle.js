// Stage 7 — the evidence bundle: a directory a client can review offline.
//
//   report.html        the self-contained findings report (no scripts)
//   cases/case-N.md    the per-case redacted Markdown (Stage 2 export)
//   pocs/poc-N.json    POC v1 replay templates (placeholders only, no
//                      credentials by construction)
//   manifest.json      file hashes + Ed25519 signature (operator key), or an
//                      explicit integrity-only label when no key is configured
//   VERIFICATION.txt   offline verification instructions
//
// One shared redaction pipeline: every artifact is produced by the same
// redactText/escape path, and the LEAK CHECK (detectSecrets over the final
// bytes) refuses the export when a known secret shape still appears — a hit
// means raw evidence leaked past redaction, so fail closed.
import {
	createHash,
	createPrivateKey,
	createPublicKey,
	sign,
	verify,
} from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalJson } from "../cases/canonical.js";
import { listPocTemplates } from "../cases/poc_v1.js";
import { exportCaseMarkdown } from "../cases/report.js";
import { getCase } from "../cases/service.js";
import { detectSecrets } from "../tools/redact.js";
import { renderHtmlReport } from "./html_report.js";

export const BUNDLE_VERSION = 1;
export const MANIFEST_NAME = "manifest.json";

/** @param {string} pem */
export function publicKeyFingerprint(pem) {
	const pub = createPublicKey(pem);
	const der = pub.export({ format: "der", type: "spki" });
	return `sha256:${createHash("sha256").update(der).digest("hex")}`;
}

/** @param {string} text */
function sha256(text) {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

/** @typedef {Record<string, string>} BundleFiles path → text bytes */

/**
 * Builds the bundle files + manifest. Deterministic: identical db state +
 * generatedAt yields byte-identical files (the manifest's generated_at is the
 * only wall-clock value, documented as such).
 * @param {import("better-sqlite3").Database} db
 * @param {import("../store/blobs.js").BlobStore | null} blobStore
 * @param {{ caseIds?: number[], generatedAt?: number, signingKeyPem?: string }} [opts]
 * @returns {{ files: BundleFiles, manifest: Record<string, unknown> }}
 */
export function buildEvidenceBundle(db, blobStore, opts = {}) {
	const allCases = /** @type {Array<{ id: number }>} */ (
		db.prepare("SELECT id FROM investigation ORDER BY id").all()
	);
	const caseIds =
		opts.caseIds === undefined
			? allCases.map((row) => row.id)
			: [...opts.caseIds].sort((a, b) => a - b);
	/** @type {BundleFiles} */
	const files = {};
	/** @type {Array<Record<string, unknown>>} */
	const manifestCases = [];
	/** @type {Array<Record<string, unknown>>} */
	const manifestPocs = [];
	/** @type {Array<Record<string, any>>} */
	const bundles = [];
	for (const caseId of caseIds) {
		const bundle = getCase(db, caseId);
		if (bundle === undefined) throw new Error(`case not found: ${caseId}`);
		bundles.push(bundle);
		const markdown = exportCaseMarkdown(db, blobStore, bundle);
		const path = `cases/case-${caseId}.md`;
		files[path] = markdown;
		manifestCases.push({
			id: caseId,
			title: String(bundle.investigation.title),
			status: String(bundle.investigation.status),
			verdict: bundle.verdict?.verdict ?? "unrecorded",
			verdict_source: bundle.verdict?.verdict_source ?? null,
			rule_id: bundle.verdict?.rule_id ?? null,
			rule_version: bundle.verdict?.rule_version ?? null,
			file: path,
			sha256: sha256(markdown),
		});
		for (const poc of listPocTemplates(db, caseId)) {
			const pocPath = `pocs/poc-${poc.id}.json`;
			// the template travels as-is: placeholders only by construction —
			// role values and derived tokens are never inside a template (I-27)
			const content = `${String(poc.template_json)}\n`;
			files[pocPath] = content;
			manifestPocs.push({
				id: poc.id,
				case_id: caseId,
				name: String(poc.name ?? ""),
				template_hash: String(poc.template_hash),
				file: pocPath,
				sha256: sha256(content),
			});
		}
	}
	const report = renderHtmlReport(db, blobStore, bundles);
	files["report.html"] = report;
	files["VERIFICATION.txt"] = verificationText(
		opts.signingKeyPem !== undefined,
	);
	/** @type {Record<string, unknown>} */
	const manifest = {
		version: BUNDLE_VERSION,
		kind: "burpclone-evidence-bundle",
		generated_at: new Date(opts.generatedAt ?? Date.now()).toISOString(),
		files: Object.fromEntries(
			Object.keys(files)
				.sort()
				.map((path) => [path, sha256(files[path] ?? "")]),
		),
		cases: manifestCases,
		pocs: manifestPocs,
	};
	if (opts.signingKeyPem === undefined) {
		manifest.integrity_only = {
			reason:
				"no operator signing key configured — hashes are integrity labels, not authenticity (docs/report.md)",
		};
	} else {
		const fingerprint = publicKeyFingerprint(opts.signingKeyPem);
		const signature = sign(
			null,
			Buffer.from(canonicalJson(manifest), "utf8"),
			createPrivateKey(opts.signingKeyPem),
		);
		manifest.signature = {
			alg: "ed25519",
			key_fingerprint: fingerprint,
			// verification material: trust it only after comparing the
			// fingerprint with the operator's out-of-band published value
			public_key_pem: createPublicKey(opts.signingKeyPem)
				.export({ format: "pem", type: "spki" })
				.toString(),
			signature_b64: signature.toString("base64"),
		};
	}
	files[MANIFEST_NAME] = `${JSON.stringify(manifest, null, "\t")}\n`;
	return { files, manifest };
}

/**
 * The leak check: refuses the export when a known secret shape survives in
 * the final bytes. Content is redacted at source, so any hit is a raw leak.
 * @param {BundleFiles} files
 */
export function leakCheck(files) {
	/** @type {string[]} */
	const problems = [];
	for (const path of Object.keys(files).sort()) {
		for (const hit of detectSecrets(files[path] ?? "")) {
			problems.push(`${path}: secret shape "${hit.kind}" (${hit.sample}…)`);
		}
	}
	return problems;
}

/**
 * Writes the bundle to a directory after the leak check. Fails closed: no
 * partial bundle is left behind on a detected secret.
 * @param {string} dir
 * @param {BundleFiles} files
 * @returns {{ paths: string[], integrity_only: boolean }}
 */
export function writeBundle(dir, files) {
	const problems = leakCheck(files);
	if (problems.length > 0) {
		throw new Error(
			`bundle-export-refused: secret shapes detected in export bytes — ${problems.join("; ")}`,
		);
	}
	mkdirSync(dir, { recursive: true });
	mkdirSync(join(dir, "cases"), { recursive: true });
	mkdirSync(join(dir, "pocs"), { recursive: true });
	/** @type {string[]} */
	const paths = [];
	for (const path of Object.keys(files).sort()) {
		writeFileSync(join(dir, ...path.split("/")), files[path] ?? "", "utf8");
		paths.push(path);
	}
	const manifest = JSON.parse(files[MANIFEST_NAME] ?? "{}");
	return {
		paths,
		integrity_only: manifest.integrity_only !== undefined,
	};
}

/** @param {boolean} signed */
function verificationText(signed) {
	const signature = signed
		? `2. Signature: the manifest is signed with Ed25519 (node:crypto). The signer's
   PUBLIC key is embedded in the manifest; trust it only after comparing its
   "key_fingerprint" with the fingerprint the operator published OUT OF BAND
   (the signing key itself never travels in the bundle).`
		: `2. Integrity-only: the operator exported this bundle WITHOUT a signing key,
   so the manifest carries an "integrity_only" label instead of a signature —
   the hashes prove byte identity, not who produced them.`;
	return `burpclone evidence bundle — offline verification
================================================

1. Hashes: every file in this bundle is listed in ${MANIFEST_NAME} under
   "files" with its SHA-256 (over the exact bytes on disk). Recompute with
   e.g.  certutil -hashfile report.html SHA256  or  sha256sum report.html,
   or run:  node engine/bin/bc.js bundle verify <this-directory>

${signature}

3. Contents: report.html (self-contained findings, no scripts, strict CSP),
   cases/*.md (redacted per-case Markdown), pocs/*.json (POC v1 replay
   templates with placeholders only — no credentials). Raw request/response
   bytes, cookies and role values are NOT part of this bundle.

4. Reproduction: live replay needs the burpclone engine, the operator's role
   profiles and an approved retest contract. Nothing in this bundle can send.
`;
}

/**
 * Verifies a bundle directory offline: file hashes first, then the Ed25519
 * signature when the manifest carries one.
 * @param {string} dir
 * @returns {{ valid: boolean, integrity_only: boolean, problems: string[], checked: string[] }}
 */
export function verifyBundle(dir) {
	/** @type {string[]} */
	const problems = [];
	/** @type {string[]} */
	const checked = [];
	let manifest;
	try {
		manifest = JSON.parse(readFileSync(join(dir, MANIFEST_NAME), "utf8"));
	} catch (error) {
		return {
			valid: false,
			integrity_only: false,
			problems: [
				`manifest unreadable: ${error instanceof Error ? error.message : String(error)}`,
			],
			checked,
		};
	}
	const files = /** @type {Record<string, string>} */ (manifest.files ?? {});
	if (Object.keys(files).length === 0) problems.push("manifest lists no files");
	for (const path of Object.keys(files).sort()) {
		let actual;
		try {
			actual = readFileSync(join(dir, ...path.split("/")));
		} catch {
			problems.push(`${path}: missing from bundle`);
			continue;
		}
		const hash = createHash("sha256").update(actual).digest("hex");
		if (hash !== files[path]) problems.push(`${path}: hash mismatch`);
		else checked.push(path);
	}
	const signature = manifest.signature;
	if (manifest.integrity_only !== undefined && signature === undefined) {
		return {
			valid: problems.length === 0,
			integrity_only: true,
			problems,
			checked,
		};
	}
	if (signature === undefined) {
		problems.push(
			"manifest carries neither a signature nor an integrity-only label",
		);
		return { valid: false, integrity_only: false, problems, checked };
	}
	if (signature.alg !== "ed25519") problems.push("unknown signature alg");
	try {
		const ok = verify(
			null,
			Buffer.from(canonicalJson({ ...manifest, signature: undefined }), "utf8"),
			createPublicKey(signature.public_key_pem),
			Buffer.from(String(signature.signature_b64), "base64"),
		);
		if (!ok)
			problems.push("signature does not verify against the embedded key");
		else checked.push("signature (ed25519)");
	} catch (error) {
		problems.push(
			`signature check failed: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	return {
		valid: problems.length === 0,
		integrity_only: false,
		problems,
		checked,
	};
}
