-- 026_audit_chain.sql: hash-chained audit log (Phase 3 Stage 1.3, I-22).
-- Every entry carries seq + prev_hash + entry_hash; the chain is computed in
-- the engine (SQLite has no sha256), so a legacy log is backfilled on open
-- (store/audit_chain.js) and every new entry is chained at insert time in
-- one writer transaction.
ALTER TABLE audit_log ADD COLUMN seq INTEGER;
ALTER TABLE audit_log ADD COLUMN prev_hash TEXT;
ALTER TABLE audit_log ADD COLUMN entry_hash TEXT;

-- The 001 triggers block UPDATE/DELETE against engine bugs — but the
-- one-time chain backfill below must WRITE the legacy rows. The triggers are
-- dropped here and re-created by chainAuditLog() in the same openDb call
-- (its transaction re-creates them unconditionally, so a fresh database gets
-- them back immediately). The triggers were never the security boundary —
-- the hash chain + signed anchor are; these only stop ordinary writers.
DROP TRIGGER IF EXISTS audit_log_no_update;
DROP TRIGGER IF EXISTS audit_log_no_delete;

CREATE UNIQUE INDEX idx_audit_log_seq ON audit_log (seq);

-- The last signed checkpoint: binds the chain head (seq + entry_hash) with
-- the operator's Ed25519 key. The anchor FILE (configured path, outside the
-- database) is the trusted copy; this row is the in-db mirror. Excluded from
-- snapshots like the audit log itself (session-local unless exported as a
-- signed digest).
CREATE TABLE audit_checkpoint (
	id INTEGER PRIMARY KEY CHECK (id = 1),
	seq INTEGER NOT NULL,
	entry_hash TEXT NOT NULL,
	created_ms INTEGER NOT NULL,
	signature TEXT NOT NULL,
	public_key TEXT NOT NULL
);