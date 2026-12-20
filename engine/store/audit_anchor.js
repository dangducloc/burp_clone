// Signed audit checkpoints — the anchor half of the tamper-evident audit
// log (Phase 3 Stage 1.3, I-22). The chain itself (seq/prev_hash/entry_hash,
// backfill, verify walk) lives in ./audit_chain.js.
//
// A checkpoint signs the chain HEAD (seq + entry_hash) with the operator's
// Ed25519 key (node:crypto — no new dependency). The signature is stored in
// the database and — when an anchor path is configured — written atomically
// to a file OUTSIDE the database: a writer who can only touch the db cannot
// re-sign it. What the anchor protects, and its honest limit (the window
// after the last checkpoint), is documented in audit_chain.js.
//
// Trust posture: under an MCP-only agent (Posture A) the key file and the
// anchor are structurally out of reach. Under a same-user shell agent
// (Posture B) they are reachable — anchoring is procedural there unless the
// key lives outside the agent's reach.

import {
	createPrivateKey,
	createPublicKey,
	sign as edSign,
	verify as edVerify,
} from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * @typedef {Object} AuditCheckpoint
 * @property {number} seq
 * @property {string} entry_hash
 * @property {number} created_ms
 * @property {string} signature - hex Ed25519 over the canonical payload
 * @property {string} public_key - PEM (SPKI) derived from the signing key
 */

/**
 * The canonical signed payload: fixed key order, UTF-8.
 * @param {{ seq: number, entry_hash: string, created_ms: number }} checkpoint
 */
function canonicalCheckpoint(checkpoint) {
	return JSON.stringify({
		seq: checkpoint.seq,
		entry_hash: checkpoint.entry_hash,
		created_ms: checkpoint.created_ms,
	});
}

/**
 * @param {AuditCheckpoint} checkpoint
 * @param {string} publicKeyPem
 */
export function verifyCheckpointSignature(checkpoint, publicKeyPem) {
	try {
		return edVerify(
			null,
			Buffer.from(canonicalCheckpoint(checkpoint), "utf8"),
			createPublicKey(publicKeyPem),
			Buffer.from(checkpoint.signature, "hex"),
		);
	} catch {
		return false;
	}
}

/**
 * Signs the current chain head with the operator's Ed25519 key. Stores the
 * checkpoint in the database and — when `anchorPath` is given — writes the
 * same blob atomically (mode 0600) to that path.
 * @param {import("better-sqlite3").Database} db
 * @param {string} privateKeyPem - the operator-held key
 * @param {string} [anchorPath]
 * @returns {AuditCheckpoint}
 */
export function signAuditCheckpoint(db, privateKeyPem, anchorPath) {
	const head = /** @type {{ seq: number, entry_hash: string } | undefined} */ (
		db
			.prepare("SELECT seq, entry_hash FROM audit_log ORDER BY id DESC LIMIT 1")
			.get()
	);
	if (head === undefined) {
		throw new Error("audit log is empty — nothing to checkpoint");
	}
	/** @type {AuditCheckpoint} */
	const checkpoint = {
		seq: head.seq,
		entry_hash: head.entry_hash,
		created_ms: Date.now(),
		signature: "",
		public_key: "",
	};
	const privateKey = createPrivateKey(privateKeyPem);
	checkpoint.signature = edSign(
		null,
		Buffer.from(canonicalCheckpoint(checkpoint), "utf8"),
		privateKey,
	).toString("hex");
	checkpoint.public_key = createPublicKey(privateKey).export({
		type: "spki",
		format: "pem",
	});
	db.prepare(
		`INSERT INTO audit_checkpoint (id, seq, entry_hash, created_ms, signature, public_key)
		 VALUES (1, @seq, @entry_hash, @created_ms, @signature, @public_key)
		 ON CONFLICT(id) DO UPDATE SET
		 	seq = @seq, entry_hash = @entry_hash, created_ms = @created_ms,
		 	signature = @signature, public_key = @public_key`,
	).run(checkpoint);
	if (anchorPath !== undefined) {
		mkdirSync(dirname(anchorPath), { recursive: true });
		const blob = JSON.stringify({ version: 1, ...checkpoint }, null, "\t");
		const temporary = `${anchorPath}.${process.pid}.tmp`;
		writeFileSync(temporary, `${blob}\n`, { encoding: "utf8", mode: 0o600 });
		renameSync(temporary, anchorPath);
	}
	return checkpoint;
}

/**
 * Reads an anchor file, returning null when absent/corrupt.
 * @param {string} anchorPath
 * @returns {AuditCheckpoint | null}
 */
export function readAnchorFile(anchorPath) {
	try {
		const value = JSON.parse(readFileSync(anchorPath, "utf8"));
		if (
			typeof value?.seq !== "number" ||
			typeof value?.entry_hash !== "string" ||
			typeof value?.created_ms !== "number" ||
			typeof value?.signature !== "string" ||
			typeof value?.public_key !== "string"
		) {
			return null;
		}
		return {
			seq: value.seq,
			entry_hash: value.entry_hash,
			created_ms: value.created_ms,
			signature: value.signature,
			public_key: value.public_key,
		};
	} catch {
		return null;
	}
}

/**
 * Derives the public key of an operator key file (PEM, Ed25519) — used to
 * verify an anchor against the OPERATOR key rather than its embedded one.
 * @param {string} privateKeyPem
 * @returns {string}
 */
export function publicKeyOf(privateKeyPem) {
	return createPublicKey(createPrivateKey(privateKeyPem)).export({
		type: "spki",
		format: "pem",
	});
}
