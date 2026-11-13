-- 016_agent_task.sql: the multi-step autonomous agent (post-MVP backlog).
--
-- A task is one goal the agent works on its own: it plans, chains read
-- tools across many provider rounds, and lands a report — decoupled from a
-- chat thread, with its own budget and audit trail. ADR-20 keeps the M11
-- guardrails intact: tasks are READ-ONLY (the read tool set only; writes
-- still go through the chatbot's confirmation card), and every step is
-- recorded here so a run can be reconstructed from the database alone.
--
--   agent_task — one goal: status lifecycle (pending → running →
--     done/error/cancelled), the step budget, the final report
--   agent_step — the journal: one row per tool call/result and the report,
--     so progress survives restarts and the UI can replay a run
--
-- Deliberately no session link: tasks are their own first-class object,
-- not a chat mode.
CREATE TABLE agent_task (
	id          INTEGER PRIMARY KEY,
	goal        TEXT    NOT NULL,
	status      TEXT    NOT NULL CHECK (status IN ('pending', 'running', 'done', 'error', 'cancelled')),
	steps_used  INTEGER NOT NULL DEFAULT 0,
	step_limit  INTEGER NOT NULL DEFAULT 25,
	result      TEXT,
	error       TEXT,
	usage       TEXT,
	created_ms  INTEGER NOT NULL,
	finished_ms INTEGER
) STRICT;

CREATE TABLE agent_step (
	id       INTEGER PRIMARY KEY,
	task_id  INTEGER NOT NULL REFERENCES agent_task (id) ON DELETE CASCADE,
	idx      INTEGER NOT NULL,
	kind     TEXT    NOT NULL CHECK (kind IN ('tool-call', 'tool-result', 'report')),
	name     TEXT,
	content  TEXT    NOT NULL,
	ts_ms    INTEGER NOT NULL
) STRICT;

CREATE INDEX idx_agent_step_task ON agent_step (task_id);
