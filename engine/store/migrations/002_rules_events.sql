-- 002: Match & Replace rules (M5) and the browser/websocket event tables
-- that v1's schema.sql described but migration 001 never created.
CREATE TABLE rule (
	id          INTEGER PRIMARY KEY,
	target      TEXT    NOT NULL CHECK (target IN ('request', 'response', 'header', 'body')),
	regex       TEXT    NOT NULL,
	replacement TEXT    NOT NULL DEFAULT '',
	order_index INTEGER NOT NULL DEFAULT 0,
	enabled     INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1))
);

CREATE TABLE browser_event (
	id            INTEGER PRIMARY KEY,
	flow_id       INTEGER REFERENCES flow (id) ON DELETE SET NULL,
	tab_id        TEXT,
	frame_id      TEXT,
	initiator     TEXT,
	resource_type TEXT,
	request_id    TEXT,
	confidence    REAL NOT NULL DEFAULT 0
);

CREATE INDEX idx_browser_event_flow ON browser_event (flow_id);

CREATE TABLE ws_message (
	id        INTEGER PRIMARY KEY,
	flow_id   INTEGER NOT NULL REFERENCES flow (id) ON DELETE CASCADE,
	direction TEXT    NOT NULL CHECK (direction IN ('client_to_server', 'server_to_client')),
	opcode    INTEGER NOT NULL,
	payload   BLOB,
	ts_ms     INTEGER NOT NULL
);

CREATE INDEX idx_ws_message_flow ON ws_message (flow_id);
