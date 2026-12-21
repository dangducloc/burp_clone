-- 029_chain_runs.sql: Stage 4 production chain protocol.
--
-- A chain run binds ONE approved contract (canonical-hash pinned) to ONE
-- typed plan. Session execution state: snapshots exclude these tables
-- (policy: exclude) so imported projects never carry live authorization —
-- approvals die with the session, exactly like the audit policy.
--
-- chain_run.status lifecycle:
--   pending-approval → approved → running → completed
--                    → cancelled | denied | expired
--   any → needs-resolution (crash mid-write; operator resolves steps)

CREATE TABLE chain_run (
  id INTEGER PRIMARY KEY,
  contract_json TEXT NOT NULL CHECK (json_valid(contract_json)),
  contract_hash TEXT NOT NULL,
  plan_json TEXT NOT NULL CHECK (json_valid(plan_json)),
  plan_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN (
    'pending-approval', 'approved', 'running', 'completed',
    'cancelled', 'denied', 'expired', 'needs-resolution'
  )),
  actor TEXT NOT NULL DEFAULT '',
  approval_channel TEXT CHECK (approval_channel IS NULL OR approval_channel IN ('ui', 'cli')),
  approval_ref TEXT,
  approved_ms INTEGER,
  created_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  sends_used INTEGER NOT NULL DEFAULT 0,
  write_used INTEGER NOT NULL DEFAULT 0,
  probe_used INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE TABLE chain_step (
  id INTEGER PRIMARY KEY,
  run_id INTEGER NOT NULL REFERENCES chain_run(id) ON DELETE CASCADE,
  step_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('observe', 'derive', 'send', 'compare', 'attach', 'verdict')),
  params_json TEXT NOT NULL CHECK (json_valid(params_json)),
  status TEXT NOT NULL CHECK (status IN (
    'pending', 'intent', 'complete', 'failed', 'aborted', 'unknown', 'refused'
  )),
  result_json TEXT CHECK (result_json IS NULL OR json_valid(result_json)),
  flow_id INTEGER,
  error TEXT,
  intent_ms INTEGER,
  terminal_ms INTEGER,
  UNIQUE (run_id, step_id)
) STRICT;

CREATE INDEX idx_chain_step_run ON chain_step (run_id, id);
