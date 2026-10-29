-- 004_intruder.sql: Intruder jobs and results (M9).
--
-- The Intruder is Repeater x N: every request it fires goes through the one
-- shared sender (engine/pipeline/sender.js), so each attempt is already
-- recorded as a flow with source = 'intruder'. These tables add the
-- job-level bookkeeping Burp needs and the engine does not have:
--
--   intruder_job     — one attack: template, payload plan, knobs, progress
--   intruder_result  — one row per fired request, linked to its flow
--
-- Conventions follow 001_init.sql: STRICT tables, integer Unix ms, JSON
-- columns validated with json_valid(). Vocabularies that will grow
-- (job.state, job.mode) are validated in zod at the API boundary, because
-- changing a CHECK means rebuilding the table.
CREATE TABLE intruder_job (
  id              INTEGER PRIMARY KEY,
  ts_ms           INTEGER NOT NULL,               -- when the job was created
  state           TEXT    NOT NULL
                  CHECK (state IN ('running', 'paused', 'done', 'cancelled', 'error')),
  mode            TEXT    NOT NULL
                  CHECK (mode IN ('sniper', 'pitchfork')),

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

-- The results table is read per job, sorted by column and paginated.
CREATE INDEX idx_intruder_result_job ON intruder_result (job_id, seq);
CREATE INDEX idx_intruder_result_flow ON intruder_result (flow_id) WHERE flow_id IS NOT NULL;
