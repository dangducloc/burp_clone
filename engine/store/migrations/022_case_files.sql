-- 022_case_files.sql: durable investigations and evidence lineage (Stage 3).
-- Polymorphic evidence IDs are validated by the engine because SQLite cannot
-- FK one column to five different tables. Raw evidence stays append-only.
CREATE TABLE investigation (
  id          INTEGER PRIMARY KEY,
  title       TEXT NOT NULL,
  summary     TEXT NOT NULL DEFAULT '',
  severity    TEXT NOT NULL CHECK (severity IN ('info', 'low', 'medium', 'high', 'critical')),
  status      TEXT NOT NULL DEFAULT 'draft'
              CHECK (status IN ('draft', 'confirmed', 'retested', 'fixed', 'reopened')),
  notes       TEXT NOT NULL DEFAULT '',
  remediation TEXT NOT NULL DEFAULT '',
  verdict     TEXT NOT NULL DEFAULT '',
  created_ms  INTEGER NOT NULL,
  updated_ms  INTEGER NOT NULL
) STRICT;

CREATE TABLE evidence_link (
  id              INTEGER PRIMARY KEY,
  investigation_id INTEGER NOT NULL REFERENCES investigation(id) ON DELETE CASCADE,
  kind            TEXT NOT NULL CHECK (kind IN ('flow', 'oast_interaction', 'dom_sink_event', 'passive_finding', 'repeater_poc')),
  evidence_id     INTEGER NOT NULL,
  role            TEXT NOT NULL CHECK (role IN ('baseline', 'proof', 'retest')),
  note            TEXT NOT NULL DEFAULT '',
  created_ms      INTEGER NOT NULL,
  UNIQUE (investigation_id, kind, evidence_id, role)
) STRICT;

CREATE INDEX idx_evidence_case ON evidence_link (investigation_id, created_ms, id);
CREATE INDEX idx_evidence_target ON evidence_link (kind, evidence_id);

CREATE TABLE flow_relation (
  id              INTEGER PRIMARY KEY,
  investigation_id INTEGER REFERENCES investigation(id) ON DELETE CASCADE,
  from_flow_id    INTEGER NOT NULL REFERENCES flow(id) ON DELETE CASCADE,
  to_flow_id      INTEGER NOT NULL REFERENCES flow(id) ON DELETE CASCADE,
  kind            TEXT NOT NULL CHECK (kind IN ('derived_from', 'retest_of', 'redirected_to')),
  created_ms      INTEGER NOT NULL,
  UNIQUE (from_flow_id, to_flow_id, kind)
) STRICT;

CREATE INDEX idx_flow_relation_case ON flow_relation (investigation_id, created_ms, id);
CREATE INDEX idx_flow_relation_from ON flow_relation (from_flow_id, kind);
