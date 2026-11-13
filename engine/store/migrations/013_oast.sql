-- 013_oast.sql: out-of-band interaction tokens and callbacks (backlog: OAST).
--
-- The OAST server is a *listener*: it never sends anything at a target. It
-- hands out a unique token, the user plants it in a payload (a URL in a
-- parameter, a header, a file name), and if the target ever fetches that URL
-- the callback lands here — proof that something on the far side processed the
-- input, which is the one thing an in-band response cannot show.
--
--   oast_token        — one generated payload URL (token), with an optional
--                       note and the flow it came from
--   oast_interaction  — one callback: who called, what they sent. `token_id`
--                       is NULL for an unknown token (recorded anyway: an
--                       unexplained callback is still evidence)
--
-- Callbacks are untrusted input from the network, so bodies are capped at
-- write time and the length is kept next to the stored bytes.
CREATE TABLE oast_token (
  id        INTEGER PRIMARY KEY,
  token     TEXT    NOT NULL UNIQUE,
  ts_ms     INTEGER NOT NULL,
  note      TEXT    NOT NULL DEFAULT '',
  flow_id   INTEGER REFERENCES flow (id) ON DELETE SET NULL,
  label     TEXT    NOT NULL DEFAULT ''    -- e.g. the payload it was planted in
) STRICT;

CREATE TABLE oast_interaction (
  id          INTEGER PRIMARY KEY,
  token_id    INTEGER REFERENCES oast_token (id) ON DELETE SET NULL,
  token       TEXT    NOT NULL,          -- as received, even when unknown
  ts_ms       INTEGER NOT NULL,
  remote_addr TEXT    NOT NULL DEFAULT '',
  method      TEXT    NOT NULL DEFAULT '',
  path        TEXT    NOT NULL DEFAULT '',   -- path + query as requested
  host_header TEXT    NOT NULL DEFAULT '',
  headers     TEXT    NOT NULL DEFAULT '[]' CHECK (json_valid(headers)),
  body        BLOB,
  body_len    INTEGER NOT NULL DEFAULT 0,
  truncated   INTEGER NOT NULL DEFAULT 0 CHECK (truncated IN (0, 1))
) STRICT;

CREATE INDEX idx_oast_interaction_token ON oast_interaction (token_id, id);
CREATE INDEX idx_oast_interaction_ts ON oast_interaction (ts_ms DESC);
