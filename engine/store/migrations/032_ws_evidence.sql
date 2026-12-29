-- 032_ws_evidence.sql: Phase 5 WebSocket parity.
--
-- rule.target gains the two WebSocket payload targets. SQLite cannot alter a
-- CHECK constraint in place, so the table is rebuilt (same pattern as 010):
-- copy every row, drop, rename. Rules stay inert in snapshots (merge_disabled).
CREATE TABLE rule_new (
	id          INTEGER PRIMARY KEY,
	target      TEXT    NOT NULL CHECK (target IN (
		'request', 'response', 'header', 'body',
		'ws_client_to_server', 'ws_server_to_client'
	)),
	regex       TEXT    NOT NULL,
	replacement TEXT    NOT NULL DEFAULT '',
	order_index INTEGER NOT NULL DEFAULT 0,
	enabled     INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1))
);

INSERT INTO rule_new (id, target, regex, replacement, order_index, enabled)
SELECT id, target, regex, replacement, order_index, enabled FROM rule;

DROP TABLE rule;
ALTER TABLE rule_new RENAME TO rule;

-- WebSocket evidence: what happened to a message once the tunnel became a
-- gate. Untouched rows keep the defaults, so every older writer stays valid.
ALTER TABLE ws_message ADD COLUMN disposition TEXT NOT NULL DEFAULT 'forwarded'
	CHECK (disposition IN ('forwarded', 'edited', 'dropped'));
ALTER TABLE ws_message ADD COLUMN via TEXT
	CHECK (via IS NULL OR via IN ('intercept', 'rule'));
ALTER TABLE ws_message ADD COLUMN original_payload BLOB;
