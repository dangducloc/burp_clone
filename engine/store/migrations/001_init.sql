-- 001_init.sql: core schema for M0 through M2b and spike S1.
-- Project, scope, flows (with full-text search), connection events, audit log.
--
-- Applied by the migration runner inside one transaction, in filename order;
-- the runner sets PRAGMA user_version to the file number afterwards.
-- Migrations are not idempotent on purpose: a re-run must fail loudly.
--
-- Conventions
--   * STRICT tables. A BLOB column rejects TEXT, so raw wire bytes can never
--     be stored as a decoded string by accident (principle: raw bytes are truth).
--   * Timestamps are integer Unix milliseconds, UTC.
--   * CHECK only for stable invariants. Vocabularies that will grow
--     (flow.source, conn_event.kind, audit_log.action, approved_by) are
--     validated by zod in the engine, because changing a CHECK means
--     rebuilding the table.
--   * One database file = one project.
--   * Per-connection pragmas (journal_mode, synchronous, foreign_keys,
--     busy_timeout) are set by the engine on every connection, not here.

-- ---------------------------------------------------------------------------
-- project: a single row describing this database file
-- ---------------------------------------------------------------------------
CREATE TABLE project (
  id          INTEGER PRIMARY KEY CHECK (id = 1),
  name        TEXT    NOT NULL,
  created_ms  INTEGER NOT NULL,
  settings    TEXT    NOT NULL DEFAULT '{}' CHECK (json_valid(settings))
) STRICT;

-- ---------------------------------------------------------------------------
-- scope_rule: include/exclude rules; exclude wins. Patterns use RE2 syntax and
-- are validated with RE2 before they are inserted.
-- ---------------------------------------------------------------------------
CREATE TABLE scope_rule (
  id          INTEGER PRIMARY KEY,
  kind        TEXT    NOT NULL CHECK (kind IN ('include', 'exclude')),
  host_regex  TEXT    NOT NULL,
  path_regex  TEXT,                                   -- NULL = any path
  enabled     INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  note        TEXT    NOT NULL DEFAULT ''
) STRICT;

-- ---------------------------------------------------------------------------
-- flow: one request/response exchange.
--
-- Lifecycle: the row is inserted when the request head has been parsed
-- (state = 'pending'), updated while the request body and the response
-- arrive, then finished once (complete / aborted / error). After that the
-- wire record is immutable; only in_scope, tags, and notes may change.
--
-- Wire bytes are stored split into head and body, exactly as seen on the
-- wire (chunked framing included). Decoded views are derived on read.
--   head = request/status line + headers + the final CRLF CRLF
--   body = small bodies inline, large bodies in a content-addressed blob file
--          (sha256 hex of the file); never both.
--   *_body_len is the number of bytes stored; when the capture cap was hit,
--   *_body_truncated = 1 and *_body_seen records how many bytes were
--   received before truncation (NULL = not truncated, total = *_body_len).
-- ---------------------------------------------------------------------------
CREATE TABLE flow (
  id                  INTEGER PRIMARY KEY,
  ts_ms               INTEGER NOT NULL,               -- when the request head was first seen
  duration_ms         INTEGER,                        -- NULL until the flow finishes
  source              TEXT    NOT NULL,               -- proxy / repeater / intruder / agent / browser / import
  state               TEXT    NOT NULL DEFAULT 'pending'
                      CHECK (state IN ('pending', 'complete', 'aborted', 'error')),
  error               TEXT,
  fidelity            TEXT    NOT NULL DEFAULT 'raw'
                      CHECK (fidelity IN ('raw', 'reconstructed')),  -- HAR import and HTTP/2 are 'reconstructed'
  in_scope            INTEGER NOT NULL DEFAULT 0 CHECK (in_scope IN (0, 1)),

  -- Derived columns for list views and filters. The raw bytes are the truth.
  scheme              TEXT    NOT NULL CHECK (scheme IN ('http', 'https', 'ws', 'wss')),
  host                TEXT    NOT NULL COLLATE NOCASE,
  port                INTEGER NOT NULL CHECK (port BETWEEN 0 AND 65535),  -- 0 = target could not be resolved
  method              TEXT    NOT NULL,
  target              TEXT    NOT NULL,               -- path + query as sent; lossy text for display and search
  http_version        TEXT,
  status              INTEGER CHECK (status IS NULL OR status BETWEEN 0 AND 999),
  req_content_type    TEXT,
  res_content_type    TEXT,

  -- Request wire bytes
  req_head            BLOB    NOT NULL CHECK (length(req_head) <= 262144),
  req_body            BLOB    CHECK (req_body IS NULL OR length(req_body) <= 262144),
  req_body_ref        TEXT    CHECK (req_body_ref IS NULL
                                     OR (length(req_body_ref) = 64 AND req_body_ref NOT GLOB '*[^0-9a-f]*')),
  req_body_len        INTEGER NOT NULL DEFAULT 0 CHECK (req_body_len >= 0),      -- bytes stored
  req_body_seen       INTEGER CHECK (req_body_seen IS NULL OR req_body_seen >= req_body_len),
  req_body_truncated  INTEGER NOT NULL DEFAULT 0 CHECK (req_body_truncated IN (0, 1)),  -- capture cap hit

  -- Response wire bytes (NULL until the response head arrives)
  res_head            BLOB    CHECK (res_head IS NULL OR length(res_head) <= 262144),
  res_body            BLOB    CHECK (res_body IS NULL OR length(res_body) <= 262144),
  res_body_ref        TEXT    CHECK (res_body_ref IS NULL
                                     OR (length(res_body_ref) = 64 AND res_body_ref NOT GLOB '*[^0-9a-f]*')),
  res_body_len        INTEGER NOT NULL DEFAULT 0 CHECK (res_body_len >= 0),
  res_body_seen       INTEGER CHECK (res_body_seen IS NULL OR res_body_seen >= res_body_len),
  res_body_truncated  INTEGER NOT NULL DEFAULT 0 CHECK (res_body_truncated IN (0, 1)),

  tls_info            TEXT    CHECK (tls_info IS NULL OR json_valid(tls_info)),   -- protocol, cipher, sni, alpn, cert fingerprint

  -- Annotations: editable after the flow is finished
  tags                TEXT    NOT NULL DEFAULT '[]' CHECK (json_valid(tags)),
  notes               TEXT    NOT NULL DEFAULT '',

  parent_flow_id      INTEGER REFERENCES flow (id) ON DELETE SET NULL,   -- edited request lineage

  CHECK (req_body IS NULL OR req_body_ref IS NULL),
  CHECK (res_body IS NULL OR res_body_ref IS NULL),
  CHECK ((req_body_truncated = 1) = (req_body_seen IS NOT NULL)),
  CHECK ((res_body_truncated = 1) = (res_body_seen IS NOT NULL))
) STRICT;

-- Few indexes on purpose: every index slows the batched writer. Add more only
-- after measuring.
CREATE INDEX idx_flow_host_id   ON flow (host, id);
CREATE INDEX idx_flow_status_id ON flow (status, id);
CREATE INDEX idx_flow_scope_id  ON flow (in_scope, id);
CREATE INDEX idx_flow_parent    ON flow (parent_flow_id) WHERE parent_flow_id IS NOT NULL;
CREATE INDEX idx_flow_pending   ON flow (id) WHERE state = 'pending';   -- crash recovery at startup

-- Once a flow leaves 'pending', its wire record is frozen. Annotation columns
-- (in_scope, tags, notes) and parent_flow_id (FK SET NULL) are not listed, so
-- they stay editable. A DELETE is still allowed (project cleanup).
CREATE TRIGGER flow_wire_record_frozen
BEFORE UPDATE OF
  ts_ms, duration_ms, source, state, error, fidelity,
  scheme, host, port, method, target, http_version, status,
  req_content_type, res_content_type,
  req_head, req_body, req_body_ref, req_body_len, req_body_seen, req_body_truncated,
  res_head, res_body, res_body_ref, res_body_len, res_body_seen, res_body_truncated,
  tls_info
ON flow
WHEN OLD.state <> 'pending'
BEGIN
  SELECT RAISE(ABORT, 'flow wire record is immutable once the flow has finished');
END;

-- ---------------------------------------------------------------------------
-- flow_text: decoded, searchable text of a finished flow, truncated by the
-- engine at 256 KB per column. Written once, when the flow completes.
-- flow_fts indexes it (external-content FTS5, so the text is stored once).
-- Deleting flows: repo.deleteFlows deletes flow_text rows explicitly, in the
-- same transaction, so the index is always cleaned.
-- Tokenizer note: unicode61 keeps the index small. If substring search inside
-- tokens (partial JWTs, ids) matters more than disk space, rebuild flow_fts
-- with tokenize = 'trigram' in a later migration.
-- ---------------------------------------------------------------------------
CREATE TABLE flow_text (
  flow_id      INTEGER PRIMARY KEY REFERENCES flow (id) ON DELETE CASCADE,
  host         TEXT,
  target       TEXT,
  req_headers  TEXT,
  res_headers  TEXT,
  req_body     TEXT,
  res_body     TEXT
) STRICT;

CREATE VIRTUAL TABLE flow_fts USING fts5(
  host, target, req_headers, res_headers, req_body, res_body,
  content = 'flow_text',
  content_rowid = 'flow_id',
  tokenize = 'unicode61 remove_diacritics 2'
);

CREATE TRIGGER flow_text_ai AFTER INSERT ON flow_text BEGIN
  INSERT INTO flow_fts (rowid, host, target, req_headers, res_headers, req_body, res_body)
  VALUES (new.flow_id, new.host, new.target, new.req_headers, new.res_headers, new.req_body, new.res_body);
END;

CREATE TRIGGER flow_text_ad AFTER DELETE ON flow_text BEGIN
  INSERT INTO flow_fts (flow_fts, rowid, host, target, req_headers, res_headers, req_body, res_body)
  VALUES ('delete', old.flow_id, old.host, old.target, old.req_headers, old.res_headers, old.req_body, old.res_body);
END;

CREATE TRIGGER flow_text_au AFTER UPDATE ON flow_text BEGIN
  INSERT INTO flow_fts (flow_fts, rowid, host, target, req_headers, res_headers, req_body, res_body)
  VALUES ('delete', old.flow_id, old.host, old.target, old.req_headers, old.res_headers, old.req_body, old.res_body);
  INSERT INTO flow_fts (rowid, host, target, req_headers, res_headers, req_body, res_body)
  VALUES (new.flow_id, new.host, new.target, new.req_headers, new.res_headers, new.req_body, new.res_body);
END;

-- ---------------------------------------------------------------------------
-- conn_event: connection-level events that never become a flow: TLS handshake
-- failures, client certificate rejections, WebSocket upgrades, passthrough
-- tunnels, timeouts. These are the errors you will hit most in M2 and M3.
-- ---------------------------------------------------------------------------
CREATE TABLE conn_event (
  id        INTEGER PRIMARY KEY,
  ts_ms     INTEGER NOT NULL,
  host      TEXT    NOT NULL,
  port      INTEGER,
  kind      TEXT    NOT NULL,          -- tls_handshake_fail / client_reject / ws_upgrade / passthrough / timeout
  detail    TEXT,
  flow_id   INTEGER REFERENCES flow (id) ON DELETE SET NULL
) STRICT;

CREATE INDEX idx_conn_event_ts ON conn_event (ts_ms);

-- ---------------------------------------------------------------------------
-- audit_log: append-only record of every tool call and approval.
-- flow_id deliberately has NO foreign key: the audit trail must survive the
-- deletion of flows. The triggers below block UPDATE and DELETE; they protect
-- against engine bugs, not against someone editing the file directly.
-- confirmed_hash: sha256 hex of the exact request bytes the user was shown;
-- the engine sends exactly those bytes.
-- ---------------------------------------------------------------------------
CREATE TABLE audit_log (
  id              INTEGER PRIMARY KEY,
  ts_ms           INTEGER NOT NULL,
  actor           TEXT    NOT NULL CHECK (actor IN ('user', 'agent', 'system')),
  action          TEXT    NOT NULL,
  params          TEXT    NOT NULL DEFAULT '{}' CHECK (json_valid(params)),
  result_summary  TEXT    NOT NULL DEFAULT '',
  approved_by     TEXT,                                  -- NULL = no approval was required
  confirmed_hash  TEXT    CHECK (confirmed_hash IS NULL
                                 OR (length(confirmed_hash) = 64 AND confirmed_hash NOT GLOB '*[^0-9a-f]*')),
  flow_id         INTEGER
) STRICT;

CREATE INDEX idx_audit_ts   ON audit_log (ts_ms);
CREATE INDEX idx_audit_flow ON audit_log (flow_id) WHERE flow_id IS NOT NULL;

CREATE TRIGGER audit_log_no_update BEFORE UPDATE ON audit_log BEGIN
  SELECT RAISE(ABORT, 'audit_log is append-only');
END;

CREATE TRIGGER audit_log_no_delete BEFORE DELETE ON audit_log BEGIN
  SELECT RAISE(ABORT, 'audit_log is append-only');
END;
