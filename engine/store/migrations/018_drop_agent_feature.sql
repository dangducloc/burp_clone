-- 018_drop_agent_feature.sql: remove agent definitions and per-session agent
-- selection. The chat/Agent features are removed in favor of the MCP server
-- as the sole AI interface.
--
--   DROP agent_def (created by 017)
--   DROP agent_id column from chat_session (added by 017)
--   DROP agent_task / agent_step (created by 016, dropped by 017; kept here
--     for idempotency on fresh DBs that apply all migrations in order)

DROP TABLE IF EXISTS agent_def;

ALTER TABLE chat_session DROP COLUMN agent_id;

DROP TABLE IF EXISTS agent_task;
DROP TABLE IF EXISTS agent_step;
