-- 009_chat_write.sql: write-capable chatbot (M11, Gate C).
--
-- A session runs in 'readonly' mode by default; switching to 'write'
-- unlocks the send_request tool for that session. Every approved send is
-- gated by a user confirmation (the shown bytes' sha256 lands in
-- audit_log.confirmed_hash) and counted against the session's write
-- budget — both enforced engine-side (ADR-7), never in prompts.
ALTER TABLE chat_session ADD COLUMN mode TEXT NOT NULL DEFAULT 'readonly' CHECK (mode IN ('readonly', 'write'));
ALTER TABLE chat_session ADD COLUMN write_used INTEGER NOT NULL DEFAULT 0;
ALTER TABLE chat_session ADD COLUMN write_limit INTEGER NOT NULL DEFAULT 20;
