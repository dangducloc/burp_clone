-- 008_chat.sql: chatbot conversations (M8, read-only phase).
--
-- A session groups the messages of one conversation; messages store the
-- user question or the assistant answer. Assistant messages keep the tool
-- calls they made (name + arguments + output size) and token usage so the
-- conversation can be replayed and audited without persisting full tool
-- outputs — replayed history collapses tool rounds into a short summary
-- (see engine/chat/manager.js). Pinned flow ids ride on the user message
-- that requested them (UI context pinning).
--
-- M11 (write-capable chatbot + guardrails, Gate C) extends this schema; it
-- does not replace it.
CREATE TABLE chat_session (
  id         INTEGER PRIMARY KEY,
  created_ms INTEGER NOT NULL,
  title      TEXT    NOT NULL DEFAULT ''
) STRICT;

CREATE TABLE chat_message (
  id              INTEGER PRIMARY KEY,
  session_id      INTEGER NOT NULL REFERENCES chat_session (id) ON DELETE CASCADE,
  ts_ms           INTEGER NOT NULL,
  role            TEXT    NOT NULL CHECK (role IN ('user', 'assistant')),
  content         TEXT    NOT NULL DEFAULT '',
  tool_calls      TEXT, -- JSON array [{id, name, input, bytes}]
  usage           TEXT, -- JSON {promptTokens, completionTokens}
  pinned_flow_ids TEXT  -- JSON array of flow ids (user messages)
) STRICT;

CREATE INDEX idx_chat_message_session ON chat_message (session_id, id);
