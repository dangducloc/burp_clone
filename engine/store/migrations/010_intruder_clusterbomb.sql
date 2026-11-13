-- 010_intruder_clusterbomb.sql: allow the Cluster bomb attack type (backlog).
--
-- 004 declared `mode` with CHECK (mode IN ('sniper', 'pitchfork')). SQLite
-- cannot alter a CHECK constraint, so the table has to be rebuilt. The
-- documented 12-step procedure toggles `PRAGMA foreign_keys` around the
-- rebuild, but that pragma is a no-op inside a transaction and applyMigrations
-- runs each migration in one — so the steps here are ordered to stay safe with
-- foreign keys ON throughout:
--
--   1. copy the jobs into a new table carrying the wider CHECK
--   2. stash the results in an unconstrained staging table — they cannot
--      survive a parent DROP, because `DROP TABLE` performs an implicit
--      DELETE FROM, which fires intruder_result's ON DELETE CASCADE
--   3. drop the old child first, then the old parent (no children left)
--   4. rename the new job table into place, recreate the result table
--      against the final name, and move the stashed rows back
--
-- intruder_job has no triggers and no other referencing table; the only
-- indexes are on intruder_result, and they are recreated at the end.

CREATE TABLE intruder_job_new (
  id              INTEGER PRIMARY KEY,
  ts_ms           INTEGER NOT NULL,               -- when the job was created
  state           TEXT    NOT NULL
                  CHECK (state IN ('running', 'paused', 'done', 'cancelled', 'error')),
  mode            TEXT    NOT NULL
                  CHECK (mode IN ('sniper', 'pitchfork', 'clusterbomb')),

  -- target as resolved from the template (display + scope context)
  scheme          TEXT    NOT NULL CHECK (scheme IN ('http', 'https')),
  host            TEXT    NOT NULL COLLATE NOCASE,
  port            INTEGER NOT NULL CHECK (port BETWEEN 0 AND 65535),
  method          TEXT    NOT NULL,
  target          TEXT    NOT NULL,               -- path + query as sent

  -- the raw template bytes (base64): ADR-2, the bytes are the truth.
  -- Payload positions are marked with the 0xA7 'section sign' byte.
  template_b64    TEXT    NOT NULL,

  positions       INTEGER NOT NULL DEFAULT 0,    -- payload positions in the template
  payload_count   INTEGER NOT NULL DEFAULT 0,    -- payloads per position

  -- knobs, as JSON: { concurrency, rate_per_sec, delay_ms, follow_redirects }
  config          TEXT    NOT NULL DEFAULT '{}' CHECK (json_valid(config)),
  -- processors, as JSON: { prefix, suffix, encode, hash }
  processors      TEXT    NOT NULL DEFAULT '{}' CHECK (json_valid(processors)),
  -- payload sources, as JSON: [{ type: manual|range|file, ... }]
  payloads        TEXT    NOT NULL DEFAULT '[]' CHECK (json_valid(payloads)),
  -- RE2 pattern matched against the response; empty = no match filter
  match_pattern   TEXT    NOT NULL DEFAULT '',

  total           INTEGER NOT NULL DEFAULT 0,    -- requests planned
  completed       INTEGER NOT NULL DEFAULT 0,    -- requests finished
  matched         INTEGER NOT NULL DEFAULT 0,    -- responses that matched

  -- baseline response the results are diffed against (NULL until known)
  baseline_status INTEGER,
  baseline_len    INTEGER,
  error           TEXT
) STRICT;

INSERT INTO intruder_job_new SELECT * FROM intruder_job;

CREATE TABLE intruder_result_stage AS SELECT * FROM intruder_result;

DROP TABLE intruder_result;
DROP TABLE intruder_job;

ALTER TABLE intruder_job_new RENAME TO intruder_job;

CREATE TABLE intruder_result (
  id          INTEGER PRIMARY KEY,
  job_id      INTEGER NOT NULL REFERENCES intruder_job (id) ON DELETE CASCADE,
  seq         INTEGER NOT NULL,                  -- position in the attack order
  position    INTEGER NOT NULL,                  -- which payload position was used
  payload     TEXT    NOT NULL,                  -- the payload value that was sent
  flow_id     INTEGER REFERENCES flow (id) ON DELETE SET NULL,
  status      INTEGER,                           -- response status code
  res_len     INTEGER NOT NULL DEFAULT 0,        -- response body length
  diff        INTEGER,                           -- body length delta vs. baseline
  matched     INTEGER NOT NULL DEFAULT 0 CHECK (matched IN (0, 1)),
  extracted   TEXT,                              -- first capture group, when present
  error       TEXT,
  ts_ms       INTEGER NOT NULL
) STRICT;

INSERT INTO intruder_result SELECT * FROM intruder_result_stage;

DROP TABLE intruder_result_stage;

-- The results table is read per job, sorted by column and paginated.
CREATE INDEX idx_intruder_result_job ON intruder_result (job_id, seq);
CREATE INDEX idx_intruder_result_flow ON intruder_result (flow_id) WHERE flow_id IS NOT NULL;
