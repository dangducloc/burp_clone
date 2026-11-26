-- 020_drop_unused_tables.sql: drop tables no code path writes any more.
--
-- `project` was declared in 001 as "a single row describing this database
-- file", but nothing ever inserted into it — it stayed empty in every
-- project file.
--
-- `chat_session` / `chat_message` belonged to the chatbot feature that was
-- removed again (018 dropped the agent tables). No code reads them, so the
-- old chat rows are dead weight.
--
-- The child table goes first: `chat_message.session_id` references
-- `chat_session`.
DROP TABLE chat_message;
DROP TABLE chat_session;
DROP TABLE project;
