-- 031_extension_run.sql: Phase 4.1 Stage 4.1.5 — extension run evidence.
--
-- One row per invoke_extension execution: the redacted result plus the
-- budget stats. These rows ARE the case-evidence payload for the
-- `extension_run` evidence kind; the extension REGISTRY (030) stays
-- machine-local while run records travel in snapshots with new ids
-- (SNAPSHOT_TABLE_POLICY: merge_new_ids).
--
-- result_json is redacted at invoke time (the same pipeline that guards MCP
-- egress) and capped by the manifest's output budget — a run record never
-- carries raw wire bytes or secrets.

CREATE TABLE extension_run (
  id INTEGER PRIMARY KEY,
  ts_ms INTEGER NOT NULL,
  extension_id TEXT NOT NULL,
  version TEXT NOT NULL,
  bundle_hash TEXT NOT NULL,
  actor TEXT NOT NULL,
  ok INTEGER NOT NULL CHECK (ok IN (0, 1)),
  error TEXT,
  result_json TEXT CHECK (result_json IS NULL OR json_valid(result_json)),
  duration_ms INTEGER NOT NULL,
  tool_calls INTEGER NOT NULL,
  send_calls INTEGER NOT NULL
) STRICT;

CREATE INDEX idx_extension_run_ts ON extension_run (ts_ms);

-- The evidence_link kind CHECK (022) is widened to accept the new kind:
-- rebuild the table exactly like migration 010 did for the Intruder mode.

CREATE TABLE evidence_link_new (
  id              INTEGER PRIMARY KEY,
  investigation_id INTEGER NOT NULL REFERENCES investigation(id) ON DELETE CASCADE,
  kind            TEXT NOT NULL CHECK (kind IN ('flow', 'oast_interaction', 'dom_sink_event', 'passive_finding', 'repeater_poc', 'extension_run')),
  evidence_id     INTEGER NOT NULL,
  role            TEXT NOT NULL CHECK (role IN ('baseline', 'proof', 'retest')),
  note            TEXT NOT NULL DEFAULT '',
  created_ms      INTEGER NOT NULL,
  UNIQUE (investigation_id, kind, evidence_id, role)
) STRICT;

INSERT INTO evidence_link_new
  SELECT id, investigation_id, kind, evidence_id, role, note, created_ms
  FROM evidence_link;
DROP TABLE evidence_link;
ALTER TABLE evidence_link_new RENAME TO evidence_link;
