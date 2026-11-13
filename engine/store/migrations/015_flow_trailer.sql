-- 015_flow_trailer.sql: HTTP/2 trailers (stage 2, ADR-19).
--
-- Stage 1 dropped trailers entirely: `trailer` sat in the bridge's
-- HOP_BY_HOP set and the translated message never carried one. Stage 2
-- records the trailer header blocks of an h2 exchange as child rows of the
-- flow, the way ws_message records frames of an upgraded flow:
--
--   direction — which side sent them: 'request' (client → origin) or
--               'response' (origin → client)
--   name/value — one row per field; h2 allows repeated field names, so the
--               table does not UNIQUE on (flow_id, name)
--
-- Trailers are separate header blocks, not message bytes: they are never
-- part of req_head/res_head, no Match & Replace rule touches them, and
-- they are recorded as they crossed the bridge.
CREATE TABLE flow_trailer (
	id        INTEGER PRIMARY KEY,
	flow_id   INTEGER NOT NULL REFERENCES flow (id) ON DELETE CASCADE,
	direction TEXT    NOT NULL CHECK (direction IN ('request', 'response')),
	name      TEXT    NOT NULL,
	value     TEXT    NOT NULL,
	ts_ms     INTEGER NOT NULL
) STRICT;

CREATE INDEX idx_flow_trailer_flow ON flow_trailer (flow_id);
