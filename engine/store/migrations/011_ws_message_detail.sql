-- 011_ws_message_detail.sql: what the WebSocket history needs beyond 002.
--
-- 002 created ws_message (flow_id, direction, opcode, payload, ts_ms) but
-- nothing ever wrote to it: the passthrough tunnel forwarded frames without
-- parsing them. The reader (engine/proxy/ws_history.js) now does, and it
-- knows two things the original shape could not store:
--
--   size — the payload length as sent, which differs from the stored payload
--          when a message is capped (WS_MAX_MESSAGE_BYTES)
--   note — why the stored payload is not exactly the wire bytes: truncated,
--          a deflate error, an unparsable frame, ...
--
-- ALTER TABLE ADD COLUMN is enough — no constraint changes, so no rebuild
-- (contrast migration 010, which had to change a CHECK).
ALTER TABLE ws_message ADD COLUMN size INTEGER NOT NULL DEFAULT 0;
ALTER TABLE ws_message ADD COLUMN note TEXT;
