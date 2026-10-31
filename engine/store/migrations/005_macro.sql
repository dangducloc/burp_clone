-- 005_macro.sql: macros (M10).
--
-- A macro is one stored request plus a list of extraction rules. Running it
-- sends the request through the shared sender (so the ADR-9 tier-2 scope
-- block applies) and captures tokens from the response; the tokens are then
-- substituted into other requests through {{name}} placeholders.
--
--   GET /login HTTP/1.1        extraction: { "name": "csrf",
--   Host: lab                    "pattern": "name=\"csrf\" value=\"([^\"]+)\"" }
--
-- The request bytes are stored base64-encoded: a macro request is raw wire
-- data, and a BLOB column would be the honest type — but the JSON API hands
-- the request to the UI as base64 anyway, so the text form keeps the row
-- readable and avoids a second encoding layer in the API.
--
-- extractions: JSON array of { "name": string, "pattern": string }.
--   The pattern is RE2 (ADR-11) and capture group 1 becomes the token value;
--   without a group the whole match is used.
-- tokens: JSON object of the last run's output, { "csrf": "abc123" }.
CREATE TABLE macro (
  id            INTEGER PRIMARY KEY,
  ts_ms         INTEGER NOT NULL,
  name          TEXT    NOT NULL,
  request_b64   TEXT    NOT NULL,
  extractions   TEXT    NOT NULL DEFAULT '[]' CHECK (json_valid(extractions)),
  tokens        TEXT    NOT NULL DEFAULT '{}' CHECK (json_valid(tokens)),
  last_run_ms   INTEGER,
  last_status   INTEGER,
  last_error    TEXT,
  notes         TEXT    NOT NULL DEFAULT ''
) STRICT;
