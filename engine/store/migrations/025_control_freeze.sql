-- 025_control_freeze.sql: operator kill switch (Phase 3 Stage 1.4).
-- Levels: 'network' refuses agent/automation sends; 'global' refuses every
-- engine send (manual UI, proxy, browser, OAST replies, Intruder, Macro).
-- Persisted on purpose: an engine restart must NOT silently lift a freeze.
-- Only the operator surface (UI/CLI behind the ADR-27 credential) lifts it;
-- no MCP tool touches this table.
CREATE TABLE control_freeze (
	id INTEGER PRIMARY KEY CHECK (id = 1),
	level TEXT NOT NULL CHECK (level IN ('network', 'global')),
	frozen_at_ms INTEGER NOT NULL,
	frozen_by TEXT NOT NULL
);