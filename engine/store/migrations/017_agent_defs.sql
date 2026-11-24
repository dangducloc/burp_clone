-- 017_agent_defs.sql: replace scanner tables and the old autonomous task
-- model with named, selectable agent definitions.
--
-- A definition is a reusable persona for Chat: its name, description, system
-- prompt, tool policy and loop budgets. Chat sessions persist the selected
-- definition. Enforcement remains engine-side: `write_enabled` only narrows
-- the tool set; M11's write mode, budget, confirmation, hash and scope gates
-- still apply.

DROP TABLE IF EXISTS scan_finding;
DROP TABLE IF EXISTS scan_job;
DROP TABLE IF EXISTS agent_step;
DROP TABLE IF EXISTS agent_task;

CREATE TABLE agent_def (
	id                INTEGER PRIMARY KEY,
	name              TEXT    NOT NULL UNIQUE COLLATE NOCASE,
	description       TEXT    NOT NULL DEFAULT '',
	system_prompt     TEXT    NOT NULL,
	write_enabled     INTEGER NOT NULL DEFAULT 0 CHECK (write_enabled IN (0, 1)),
	max_rounds        INTEGER NOT NULL DEFAULT 12 CHECK (max_rounds BETWEEN 1 AND 50),
	output_budget_bytes INTEGER NOT NULL DEFAULT 16384 CHECK (output_budget_bytes BETWEEN 1024 AND 131072),
	created_ms        INTEGER NOT NULL,
	updated_ms        INTEGER NOT NULL
) STRICT;

ALTER TABLE chat_session ADD COLUMN agent_id INTEGER REFERENCES agent_def (id) ON DELETE SET NULL;

INSERT INTO agent_def (name, description, system_prompt, write_enabled, max_rounds, output_budget_bytes, created_ms, updated_ms)
VALUES
	(
		'Recon',
		'Read-only analysis of recorded traffic.',
		'You are a reconnaissance assistant. Answer strictly from recorded HTTP traffic. Cite flow ids and distinguish facts from inferences.',
		0, 12, 16384, strftime('%s','now') * 1000, strftime('%s','now') * 1000
	),
	(
		'Web Pentest',
		'Confirmed write-mode probing with one approved request at a time.',
		'You are a web penetration-testing assistant. Prefer structured flow mutations, test one value at a time, and require observable evidence before claiming a finding.',
		1, 16, 16384, strftime('%s','now') * 1000, strftime('%s','now') * 1000
	),
	(
		'Reporter',
		'Turn captured evidence into a concise, sourced report.',
		'You are a security reporting assistant. Produce concise findings with severity, evidence, affected requests and remediation. Never invent evidence.',
		0, 10, 32768, strftime('%s','now') * 1000, strftime('%s','now') * 1000
	);
