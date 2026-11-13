-- 014_dom_sinks.sql: DOM XSS sink hits reported by the browser extension
-- (backlog: MV3 extension).
--
-- The proxy sees requests; it cannot see that a page assigned a URL fragment
-- into `innerHTML`. The extension's MAIN-world hook reports those assignments
-- and the engine stores them here, next to the flow they most likely belong to
-- (`flow_id` is resolved best-effort from the page URL at insert time, NULL
-- when the proxy never saw that URL).
--
-- The values come from a page, so they are untrusted: the stored snippet is
-- capped, its true length rides along, and the UI renders it as text.
CREATE TABLE dom_sink_event (
  id        INTEGER PRIMARY KEY,
  ts_ms     INTEGER NOT NULL,
  sink      TEXT    NOT NULL,                -- innerHTML / eval / setAttribute:onclick …
  target    TEXT    NOT NULL DEFAULT '',     -- element or attribute it landed on
  page_url  TEXT    NOT NULL DEFAULT '',
  frame_url TEXT    NOT NULL DEFAULT '',     -- the reporting frame when it differs
  value     TEXT    NOT NULL DEFAULT '',     -- the value that was about to be inserted
  value_len INTEGER NOT NULL DEFAULT 0,
  truncated INTEGER NOT NULL DEFAULT 0 CHECK (truncated IN (0, 1)),
  flow_id   INTEGER REFERENCES flow (id) ON DELETE SET NULL
) STRICT;

CREATE INDEX idx_dom_sink_ts ON dom_sink_event (ts_ms DESC);
CREATE INDEX idx_dom_sink_flow ON dom_sink_event (flow_id);
