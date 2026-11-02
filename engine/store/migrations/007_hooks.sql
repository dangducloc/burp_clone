-- 007_hooks.sql: hook configuration + a stable exchange id for hook payloads.
--
-- Hooks were in-memory only, so their configuration died with the process
-- and an API instance without the shared registry served CRUD that never
-- reached the proxy. The configuration now lives in the database, and both
-- the proxy and the API read it from there.
--
-- flow.exchange_id: a per-exchange id generated before the request leaves
-- the proxy. The flow row is written by the batch writer (ADR-3), so at the
-- moment the `on_request` hook fires the row (and its id) may not exist yet
-- — the exchange id lets a hook consumer join the request event with the
-- later response event and with the flow row.
ALTER TABLE flow ADD COLUMN exchange_id TEXT;

CREATE UNIQUE INDEX idx_flow_exchange_id ON flow (exchange_id)
	WHERE exchange_id IS NOT NULL;

CREATE TABLE hook (
  id            INTEGER PRIMARY KEY,
  created_ms    INTEGER NOT NULL,
  name          TEXT    NOT NULL,
  event         TEXT    NOT NULL CHECK (event IN ('on_request', 'on_response')),
  url           TEXT    NOT NULL,
  include_body  INTEGER NOT NULL DEFAULT 0 CHECK (include_body IN (0, 1)),
  redact_secrets INTEGER NOT NULL DEFAULT 1 CHECK (redact_secrets IN (0, 1)),
  max_bytes     INTEGER NOT NULL DEFAULT 65536 CHECK (max_bytes > 0),
  timeout_ms    INTEGER NOT NULL DEFAULT 3000 CHECK (timeout_ms > 0),
  enabled       INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1))
) STRICT;
