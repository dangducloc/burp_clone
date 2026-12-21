-- 028_conclusion_semantics.sql: Stage 2 conclusion semantics.
--
-- Verdicts are structured history rows (case_verdict); the current one is
-- mirrored into investigation.current_verdict_id by the verdict service only.
-- The legacy free-text investigation.verdict column stays as a compatibility
-- field that only the verdict service writes from now on — existing rows are
-- never migrated into confirmed/fixed conclusions.
--
-- POC format v1 is a replay-template artifact (placeholders for role values
-- and derived values, materialized only in the sender). repeater_poc remains
-- the separate raw local Repeater hand-off.

CREATE TABLE case_verdict (
  id INTEGER PRIMARY KEY,
  investigation_id INTEGER NOT NULL REFERENCES investigation(id) ON DELETE CASCADE,
  verdict TEXT NOT NULL CHECK (verdict IN ('draft', 'confirmed', 'inconclusive', 'fixed', 'changed')),
  verdict_source TEXT NOT NULL CHECK (verdict_source IN ('rule', 'operator')),
  rule_id TEXT,
  rule_version INTEGER,
  verdict_reason TEXT NOT NULL DEFAULT '',
  verified_by TEXT NOT NULL DEFAULT '',
  environment_fingerprint TEXT NOT NULL DEFAULT '',
  plan_ref TEXT NOT NULL DEFAULT '',
  run_ref TEXT NOT NULL DEFAULT '',
  inputs_json TEXT NOT NULL DEFAULT '' CHECK (inputs_json = '' OR json_valid(inputs_json)),
  invalidated_ms INTEGER,
  verdict_ms INTEGER NOT NULL
) STRICT;

CREATE INDEX idx_case_verdict_case ON case_verdict (investigation_id, verdict_ms, id);

ALTER TABLE investigation ADD COLUMN current_verdict_id INTEGER REFERENCES case_verdict(id);

CREATE TABLE poc_template (
  id INTEGER PRIMARY KEY,
  investigation_id INTEGER REFERENCES investigation(id) ON DELETE CASCADE,
  name TEXT NOT NULL DEFAULT '',
  template_json TEXT NOT NULL CHECK (json_valid(template_json)),
  template_hash TEXT NOT NULL,
  expectation_json TEXT NOT NULL DEFAULT '' CHECK (expectation_json = '' OR json_valid(expectation_json)),
  environment_fingerprint TEXT NOT NULL DEFAULT '',
  created_ms INTEGER NOT NULL,
  expires_ms INTEGER
) STRICT;
