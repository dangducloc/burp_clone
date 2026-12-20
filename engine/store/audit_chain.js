// Hash-chained audit log (Phase 3 Stage 1.3, invariant I-22).
//
// Every audit entry carries `seq`, `prev_hash` and `entry_hash`: the entry
// hash is SHA-256 over the canonical fields of the entry INCLUDING the
// previous hash, so the log is a chain — editing, deleting or reordering any
// entry breaks every hash after it, and the break is localizable.
//
// What the anchor protects (stated honestly, per the plan):
//   - The chain walk detects edits, deletes, truncation and recomputation of
//     the log AT ANY POSITION — a recomputed chain must still start at seq 1
//     and end at the head.
//   - A signed CHECKPOINT binds the chain head (seq + entry_hash) with an
//     operator-held Ed25519 key (./audit_anchor.js). With a checkpoint in
//     place, ANY deviation from the signed state is detected: entries at/before
//     the checkpoint changed (even fully recomputed — the checkpointed head
//     hash no longer matches), or the log was truncated below the checkpoint.
//   - The window AFTER the last checkpoint is only protected by the chain
//     walk itself: an attacker who edits and recomputes tail entries without
//     touching the checkpointed head is not detected until the next
//     checkpoint. Checkpoints are therefore operator actions (REST) and
//     should be taken regularly — the honest limit, not a hidden one.
//   - Under a same-user shell posture (Posture B) the key file is reachable
//     by the agent: anchoring is procedural there unless the key/anchor
//     lives outside its reach. Under an MCP-only posture (Posture A) the
//     anchor file is structurally out of reach.
//
// SQLite has no sha256, so the chain lives in the engine: `openDb` backfills
// a legacy log once (one transaction), and every append is chained in one
// writer transaction (better-sqlite3 is synchronous — no interleaving
// writer exists between the head read and the insert).

import { createHash } from "node:crypto";
import { readAnchorFile, verifyCheckpointSignature } from "./audit_anchor.js";

/** The first entry's prev_hash — a documented constant, not a secret. */
export const AUDIT_GENESIS = "";

/**
 * @typedef {Object} AuditChainRow
 * @property {number} id
 * @property {number} seq
 * @property {number} ts_ms
 * @property {string} actor
 * @property {string} action
 * @property {string} params
 * @property {string} result_summary
 * @property {string | null} approved_by
 * @property {string | null} confirmed_hash
 * @property {number | null} flow_id
 * @property {string} prev_hash
 * @property {string} entry_hash
 */

/**
 * The canonical hash input: every stored field of the entry in a fixed key
 * order (entry_hash itself is excluded — it IS the hash). Deterministic:
 * the same fields always produce the same hex digest.
 * @param {AuditChainRow} row
 */
function canonicalAudit(row) {
	return JSON.stringify({
		seq: row.seq,
		ts_ms: row.ts_ms,
		actor: row.actor,
		action: row.action,
		params: row.params,
		result_summary: row.result_summary,
		approved_by: row.approved_by,
		confirmed_hash: row.confirmed_hash,
		flow_id: row.flow_id,
		prev_hash: row.prev_hash,
	});
}

/**
 * @param {AuditChainRow} row
 * @returns {string} hex sha256
 */
export function computeEntryHash(row) {
	return createHash("sha256").update(canonicalAudit(row), "utf8").digest("hex");
}

/**
 * Appends one entry, chained. The head read + insert commit in ONE writer
 * transaction. `entry` matches the repo's AuditEntry shape.
 * @param {import("better-sqlite3").Database} db
 * @param {import("./repo_events.js").AuditEntry} entry
 * @returns {number} the new audit_log id
 */
export function appendAuditEntry(db, entry) {
	const tsMs = entry.tsMs ?? Date.now();
	const params = entry.params ?? "{}";
	const resultSummary = entry.resultSummary ?? "";
	const approvedBy = entry.approvedBy ?? null;
	const confirmedHash = entry.confirmedHash ?? null;
	const flowId = entry.flowId ?? null;
	const write = db.transaction(() => {
		const head =
			/** @type {{ seq: number, entry_hash: string } | undefined} */ (
				db
					.prepare(
						"SELECT seq, entry_hash FROM audit_log WHERE seq IS NOT NULL ORDER BY seq DESC LIMIT 1",
					)
					.get()
			);
		const seq = head === undefined ? 1 : head.seq + 1;
		const prevHash = head === undefined ? AUDIT_GENESIS : head.entry_hash;
		/** @type {AuditChainRow} */
		const row = {
			id: 0,
			seq,
			ts_ms: tsMs,
			actor: entry.actor,
			action: entry.action,
			params,
			result_summary: resultSummary,
			approved_by: approvedBy,
			confirmed_hash: confirmedHash,
			flow_id: flowId,
			prev_hash: prevHash,
			entry_hash: "",
		};
		row.entry_hash = computeEntryHash(row);
		const info = db
			.prepare(
				`INSERT INTO audit_log (ts_ms, actor, action, params, result_summary,
					 approved_by, confirmed_hash, flow_id, seq, prev_hash, entry_hash)
				 VALUES (@ts_ms, @actor, @action, @params, @result_summary,
					 @approved_by, @confirmed_hash, @flow_id, @seq, @prev_hash, @entry_hash)`,
			)
			.run(row);
		return Number(info.lastInsertRowid);
	});
	return write();
}

// The 001 trigger definitions, re-created verbatim after the backfill. They
// block UPDATE/DELETE against engine bugs — not against someone editing the
// database file directly (that is what the hash chain detects). Migration
// 026 drops them so the one-time backfill can write; this transaction puts
// them back.
const TRIGGER_DDL = [
	// IF NOT EXISTS: two processes opening the same database race here (the
	// migration path has the same race); the last writer always leaves the
	// triggers in place
	`CREATE TRIGGER IF NOT EXISTS audit_log_no_update BEFORE UPDATE ON audit_log BEGIN
	  SELECT RAISE(ABORT, 'audit_log is append-only');
	END`,
	`CREATE TRIGGER IF NOT EXISTS audit_log_no_delete BEFORE DELETE ON audit_log BEGIN
	  SELECT RAISE(ABORT, 'audit_log is append-only');
	END`,
];

/**
 * True when the database carries the Stage 1.3 chain columns — a database
 * still on an older schema version (a partial-migration test fixture, say)
 * has neither the columns nor anything to backfill.
 * @param {import("better-sqlite3").Database} db
 */
function hasChainColumns(db) {
	return (
		db
			.prepare(
				"SELECT 1 FROM pragma_table_info('audit_log') WHERE name = 'entry_hash'",
			)
			.get() !== undefined
	);
}

/**
 * One-time backfill: chains every audit row that has no hash yet (a log
 * written before Stage 1.3), in id order, continuing from the last chained
 * row. Idempotent — a fully chained log only re-creates the append-only
 * triggers (migration 026 drops them for the backfill's sake). Runs from
 * `openDb`, in one transaction.
 * @param {import("better-sqlite3").Database} db
 * @returns {number} how many rows were chained
 */
export function chainAuditLog(db) {
	if (!hasChainColumns(db)) return 0;
	const write = db.transaction(() => {
		db.exec("DROP TRIGGER IF EXISTS audit_log_no_update");
		db.exec("DROP TRIGGER IF EXISTS audit_log_no_delete");
		let backfilled = 0;
		const nulls = db
			.prepare("SELECT id FROM audit_log WHERE entry_hash IS NULL ORDER BY id")
			.all();
		if (nulls.length > 0) {
			const firstNull = /** @type {{ id: number }} */ (nulls[0]).id;
			const head =
				/** @type {{ seq: number, entry_hash: string } | undefined} */ (
					db
						.prepare(
							"SELECT seq, entry_hash FROM audit_log WHERE id < ? AND entry_hash IS NOT NULL ORDER BY id DESC LIMIT 1",
						)
						.get(firstNull)
				);
			let seq = head === undefined ? 1 : head.seq + 1;
			let prevHash = head === undefined ? AUDIT_GENESIS : head.entry_hash;
			const update = db.prepare(
				"UPDATE audit_log SET seq = @seq, prev_hash = @prevHash, entry_hash = @entryHash WHERE id = @id",
			);
			const rows = /** @type {AuditChainRow[]} */ (
				db
					.prepare(
						"SELECT * FROM audit_log WHERE entry_hash IS NULL ORDER BY id",
					)
					.all()
			);
			for (const row of rows) {
				/** @type {AuditChainRow} */
				const entry = { ...row, seq, prev_hash: prevHash, entry_hash: "" };
				entry.entry_hash = computeEntryHash(entry);
				update.run({
					id: row.id,
					seq,
					prevHash,
					entryHash: entry.entry_hash,
				});
				seq += 1;
				prevHash = entry.entry_hash;
			}
			backfilled = nulls.length;
		}
		for (const ddl of TRIGGER_DDL) db.exec(ddl);
		return backfilled;
	});
	return write();
}

/**
 * @typedef {Object} AuditVerifyResult
 * @property {boolean} ok
 * @property {number} entries
 * @property {{ id: number, seq: number | null, reason: string } | null} brokenAt -
 *   the first entry the chain walk could not vouch for
 * @property {{ seq: number, createdMs: number, source: "anchor" | "database",
 *   valid: boolean, reason?: string } | null} checkpoint - null when none exists
 */

/**
 * Walks the chain and reports the FIRST broken/missing entry, then checks
 * the checkpoint (anchor file when configured, else the database row).
 * @param {import("better-sqlite3").Database} db
 * @param {{ anchorPath?: string, publicKeyPem?: string }} [opts] -
 *   publicKeyPem: derive from the operator's configured key to verify the
 *   anchor signature against the OPERATOR key, not the (swappable) embedded
 *   one. Without it the embedded key verifies — weaker, stated as such.
 * @returns {AuditVerifyResult}
 */
export function verifyAudit(db, opts = {}) {
	const rows = /** @type {AuditChainRow[]} */ (
		db.prepare("SELECT * FROM audit_log ORDER BY id").all()
	);
	/** @type {{ id: number, seq: number | null, reason: string } | null} */
	let brokenAt = null;
	let prevHash = AUDIT_GENESIS;
	let expectedSeq = 1;
	for (const row of rows) {
		if (row.seq !== expectedSeq) {
			brokenAt = {
				id: row.id,
				seq: row.seq ?? null,
				reason:
					expectedSeq === 1 && row.seq !== 1
						? `head deleted or chain starts at seq ${row.seq}`
						: `seq gap: expected ${expectedSeq}, found ${row.seq ?? "null"}`,
			};
			break;
		}
		if (row.prev_hash !== prevHash) {
			brokenAt = { id: row.id, seq: row.seq, reason: "prev_hash mismatch" };
			break;
		}
		if (row.entry_hash !== computeEntryHash(row)) {
			brokenAt = {
				id: row.id,
				seq: row.seq,
				reason: "entry_hash mismatch (entry edited or recomputed)",
			};
			break;
		}
		expectedSeq += 1;
		prevHash = row.entry_hash;
	}

	// --- the checkpoint ------------------------------------------------------
	/** @type {AuditVerifyResult["checkpoint"]} */
	let checkpoint = null;
	if (hasChainColumns(db) && hasCheckpointTable(db)) {
		const anchor =
			opts.anchorPath === undefined ? null : readAnchorFile(opts.anchorPath);
		const stored =
			anchor ??
			/** @type {import("./audit_anchor.js").AuditCheckpoint | null} */ (
				db
					.prepare(
						"SELECT seq, entry_hash, created_ms, signature, public_key FROM audit_checkpoint WHERE id = 1",
					)
					.get() ?? null
			);
		if (stored !== null) {
			const publicKey =
				opts.publicKeyPem !== undefined ? opts.publicKeyPem : stored.public_key;
			const valid = verifyCheckpointSignature(stored, publicKey);
			/** @type {string | undefined} */
			let reason;
			if (!valid) {
				reason = "checkpoint signature invalid";
			} else if (rows.length === 0) {
				reason = "checkpoint exists but the audit log is empty";
			} else {
				const head = rows[rows.length - 1];
				if (stored.seq > head.seq) {
					reason = `log truncated: checkpoint signed seq ${stored.seq}, chain ends at ${head.seq}`;
				} else {
					const bound = rows.find((row) => row.seq === stored.seq);
					if (bound === undefined || bound.entry_hash !== stored.entry_hash) {
						reason = `entries recomputed since trusted checkpoint (seq ${stored.seq})`;
					}
				}
			}
			checkpoint = {
				seq: stored.seq,
				createdMs: stored.created_ms,
				source: anchor === null ? "database" : "anchor",
				valid: reason === undefined,
				...(reason === undefined ? {} : { reason }),
			};
		}
	}

	return {
		ok: brokenAt === null && (checkpoint === null || checkpoint.valid),
		entries: rows.length,
		brokenAt,
		checkpoint,
	};
}

/**
 * @param {import("better-sqlite3").Database} db
 */
function hasCheckpointTable(db) {
	return (
		db
			.prepare(
				"SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'audit_checkpoint'",
			)
			.get() !== undefined
	);
}
