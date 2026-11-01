-- 006_passive.sql: passive check findings (M12).
--
-- Findings are produced by the pure checks in engine/tools/passive/checks.js
-- and saved per flow (one scan replaces the previous findings of that flow,
-- so a rescan never duplicates). `detail` is part of the unique key because a
-- single response can legitimately carry several findings of the same check
-- (e.g. three cookies without HttpOnly).
CREATE TABLE passive_finding (
  id       INTEGER PRIMARY KEY,
  flow_id  INTEGER NOT NULL REFERENCES flow(id) ON DELETE CASCADE,
  ts_ms    INTEGER NOT NULL,
  check_id TEXT    NOT NULL,
  severity TEXT    NOT NULL CHECK (severity IN ('low', 'medium', 'high')),
  title    TEXT    NOT NULL,
  detail   TEXT    NOT NULL DEFAULT '',
  UNIQUE (flow_id, check_id, detail)
) STRICT;

CREATE INDEX idx_passive_finding_flow ON passive_finding (flow_id);
CREATE INDEX idx_passive_finding_severity ON passive_finding (severity);
