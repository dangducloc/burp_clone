-- 030_extension.sql: Phase 4.1 Stage 4.1.0 — the extension registry (PLAN.phase4.md).
--
-- One row per installed extension. The registry is machine-local operator
-- state: it is absent from SNAPSHOT_TABLE_POLICY, so snapshot exports exclude
-- it (same default the chain tables rely on), and there is no MCP write path
-- to this table — install/enable/disable/remove happen only through
-- operator-authenticated CLI/REST (I-35).
--
-- extension.signature_status:
--   verified     — the bundle's Ed25519 signature verified at install time
--   unsigned-dev — installed with --allow-unsigned; loud audit entry
--
-- `enable` re-verifies the managed bundle hash before flipping enabled (a
-- tampered or replaced bundle refuses enable, I-37).

CREATE TABLE extension (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  version TEXT NOT NULL,
  manifest_json TEXT NOT NULL CHECK (json_valid(manifest_json)),
  manifest_hash TEXT NOT NULL,
  bundle_dir TEXT NOT NULL,
  bundle_hash TEXT NOT NULL,
  signature_status TEXT NOT NULL CHECK (signature_status IN (
    'verified', 'unsigned-dev'
  )),
  key_fingerprint TEXT,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  installed_ms INTEGER NOT NULL,
  installed_by TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT ''
) STRICT;
