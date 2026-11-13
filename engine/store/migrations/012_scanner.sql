-- 012_scanner.sql: lightweight active scanner jobs and findings (backlog).
--
-- The scanner is the first tool that *attacks* a target on purpose, so its
-- bookkeeping is split the way the safety model is:
--
--   scan_job      — one scan: the request that was probed, the checks and
--                   insertion points it covered, the plan hash the user
--                   confirmed, and progress
--   scan_finding  — one hit: check, severity, the point and payload that
--                   produced it, the evidence excerpt, and the flow so the
--                   exact request/response can be opened in History
--
-- Every probe is a flow (source = 'scanner'), so scope enforcement, byte-exact
-- storage and search all work on scanner traffic with no special cases.
-- `plan_hash` is the confirmation record: the engine refuses to start a scan
-- whose plan no longer hashes to it (the M11 pattern, ADR-7).
CREATE TABLE scan_job (
  id              INTEGER PRIMARY KEY,
  ts_ms           INTEGER NOT NULL,
  state           TEXT    NOT NULL
                  CHECK (state IN ('running', 'done', 'cancelled', 'error')),

  -- the flow the scan was derived from (NULL if it is deleted later)
  flow_id         INTEGER REFERENCES flow (id) ON DELETE SET NULL,

  -- target as resolved from the probed request
  scheme          TEXT    NOT NULL CHECK (scheme IN ('http', 'https')),
  host            TEXT    NOT NULL COLLATE NOCASE,
  port            INTEGER NOT NULL CHECK (port BETWEEN 0 AND 65535),
  method          TEXT    NOT NULL,
  target          TEXT    NOT NULL,

  -- the request as probed (base64), so a scan can be explained after the fact
  request_b64     TEXT    NOT NULL,
  plan_hash       TEXT    NOT NULL,

  -- checks, insertion points and knobs, as JSON
  checks          TEXT    NOT NULL DEFAULT '[]' CHECK (json_valid(checks)),
  points          TEXT    NOT NULL DEFAULT '[]' CHECK (json_valid(points)),
  config          TEXT    NOT NULL DEFAULT '{}' CHECK (json_valid(config)),

  total           INTEGER NOT NULL DEFAULT 0,    -- probes planned (excl. baseline)
  completed       INTEGER NOT NULL DEFAULT 0,
  finding_count   INTEGER NOT NULL DEFAULT 0,

  baseline_status INTEGER,
  baseline_len    INTEGER,
  error           TEXT
) STRICT;

CREATE TABLE scan_finding (
  id        INTEGER PRIMARY KEY,
  job_id    INTEGER NOT NULL REFERENCES scan_job (id) ON DELETE CASCADE,
  ts_ms     INTEGER NOT NULL,
  check_id  TEXT    NOT NULL,
  severity  TEXT    NOT NULL CHECK (severity IN ('low', 'medium', 'high')),
  title     TEXT    NOT NULL,
  point     TEXT    NOT NULL,
  payload   TEXT    NOT NULL,
  flow_id   INTEGER REFERENCES flow (id) ON DELETE SET NULL,
  evidence  TEXT    NOT NULL DEFAULT '',
  -- one row per (check, point, payload): a rescan of the same plan cannot
  -- duplicate a hit, and two payloads that both work stay two rows
  UNIQUE (job_id, check_id, point, payload)
) STRICT;

CREATE INDEX idx_scan_finding_job ON scan_finding (job_id, id);
CREATE INDEX idx_scan_finding_severity ON scan_finding (severity);
CREATE INDEX idx_scan_job_ts ON scan_job (ts_ms DESC);
