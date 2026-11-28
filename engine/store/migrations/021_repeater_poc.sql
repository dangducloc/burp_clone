-- 021_repeater_poc.sql: proof-of-concept requests parked for the Repeater.
--
-- An MCP client (or the REST API) can hand a prepared request to the
-- operator's Repeater without sending it: the bytes are parked here and the
-- UI opens them as a new tab when it looks for pending POCs.
--
-- The MCP server runs in its own process, so the handoff travels through the
-- project database — the one substrate both processes share. Nothing is sent
-- when a POC is parked; the operator presses Send in the Repeater.
--
-- The request bytes are stored raw (ADR-2): the head and the body stay
-- byte-exact, and a large body goes to the content-addressed blob store
-- instead of the row.
CREATE TABLE repeater_poc (
  id           INTEGER PRIMARY KEY,
  ts_ms        INTEGER NOT NULL,
  name         TEXT    NOT NULL DEFAULT '',   -- the Repeater tab label
  scheme       TEXT    NOT NULL DEFAULT 'http',
  port         INTEGER,                        -- null = the request states none
  host         TEXT    NOT NULL DEFAULT '',
  target       TEXT    NOT NULL DEFAULT '',    -- path + query, as sent
  method       TEXT    NOT NULL DEFAULT '',
  req_head     BLOB    NOT NULL,
  req_body     BLOB,
  req_body_ref TEXT,
  req_body_len INTEGER NOT NULL DEFAULT 0,
  flow_id      INTEGER REFERENCES flow (id) ON DELETE SET NULL,
  notes        TEXT    NOT NULL DEFAULT '',
  claimed_at   INTEGER                         -- when the UI took it
) STRICT;

CREATE INDEX idx_repeater_poc_pending ON repeater_poc (claimed_at, id);
