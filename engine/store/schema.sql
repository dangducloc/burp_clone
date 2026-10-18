-- burpclone schema v1 (PLAN.md "Data Model")
-- v1 tables: project, scope_rule, flow, conn_event, browser_event,
-- ws_message, rule, audit_log
-- (finding / macro / chat_* arrive with their own milestones)
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS project (
	id INTEGER PRIMARY KEY,
	name TEXT NOT NULL UNIQUE,
	settings TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS scope_rule (
	id INTEGER PRIMARY KEY,
	kind TEXT NOT NULL CHECK (kind IN ('include', 'exclude')),
	host_regex TEXT NOT NULL,
	path_regex TEXT NOT NULL DEFAULT '',
	enabled INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS flow (
	id INTEGER PRIMARY KEY,
	ts INTEGER NOT NULL,
	source TEXT NOT NULL CHECK (source IN ('proxy', 'repeater', 'intruder', 'agent', 'browser', 'import')),
	scheme TEXT NOT NULL,
	host TEXT NOT NULL,
	port INTEGER NOT NULL,
	method TEXT NOT NULL,
	path TEXT NOT NULL,
	state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'complete', 'aborted', 'error')),
	error TEXT,
	status INTEGER,
	length INTEGER,
	duration_ms INTEGER,
	req_raw BLOB,
	res_raw BLOB,
	req_body_ref TEXT,
	res_body_ref TEXT,
	in_scope INTEGER NOT NULL DEFAULT 0,
	fidelity TEXT NOT NULL DEFAULT 'raw' CHECK (fidelity IN ('raw', 'reconstructed')),
	tls_info TEXT,
	tags TEXT NOT NULL DEFAULT '',
	notes TEXT NOT NULL DEFAULT '',
	parent_flow_id INTEGER REFERENCES flow(id)
);

CREATE INDEX IF NOT EXISTS idx_flow_ts ON flow (ts DESC);
CREATE INDEX IF NOT EXISTS idx_flow_host ON flow (host);
CREATE INDEX IF NOT EXISTS idx_flow_source ON flow (source);
CREATE INDEX IF NOT EXISTS idx_flow_state ON flow (state);
CREATE INDEX IF NOT EXISTS idx_flow_parent ON flow (parent_flow_id);

CREATE TABLE IF NOT EXISTS conn_event (
	id INTEGER PRIMARY KEY,
	ts INTEGER NOT NULL,
	host TEXT NOT NULL,
	port INTEGER NOT NULL,
	kind TEXT NOT NULL CHECK (kind IN ('tls_handshake_fail', 'client_reject', 'ws_upgrade', 'passthrough', 'timeout')),
	detail TEXT,
	flow_id INTEGER REFERENCES flow(id)
);

CREATE INDEX IF NOT EXISTS idx_conn_event_ts ON conn_event (ts DESC);

CREATE TABLE IF NOT EXISTS browser_event (
	id INTEGER PRIMARY KEY,
	flow_id INTEGER REFERENCES flow(id),
	tab_id TEXT,
	frame_id TEXT,
	initiator TEXT,
	resource_type TEXT,
	request_id TEXT,
	confidence REAL NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_browser_event_flow ON browser_event (flow_id);

CREATE TABLE IF NOT EXISTS ws_message (
	id INTEGER PRIMARY KEY,
	flow_id INTEGER NOT NULL REFERENCES flow(id),
	direction TEXT NOT NULL CHECK (direction IN ('client_to_server', 'server_to_client')),
	opcode INTEGER NOT NULL,
	payload BLOB,
	ts INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ws_message_flow ON ws_message (flow_id);

-- plan calls this column "order"; renamed order_index because ORDER is reserved SQL
CREATE TABLE IF NOT EXISTS rule (
	id INTEGER PRIMARY KEY,
	target TEXT NOT NULL CHECK (target IN ('request', 'response', 'header', 'body')),
	regex TEXT NOT NULL,
	replacement TEXT NOT NULL DEFAULT '',
	order_index INTEGER NOT NULL DEFAULT 0,
	enabled INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS audit_log (
	id INTEGER PRIMARY KEY,
	ts INTEGER NOT NULL,
	actor TEXT NOT NULL CHECK (actor IN ('user', 'agent')),
	action TEXT NOT NULL,
	params TEXT NOT NULL DEFAULT '{}',
	result_summary TEXT NOT NULL DEFAULT '',
	approved_by TEXT,
	confirmed_hash TEXT,
	flow_id INTEGER REFERENCES flow(id)
);

CREATE INDEX IF NOT EXISTS idx_audit_log_ts ON audit_log (ts DESC);
