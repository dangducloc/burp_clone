-- 003: M7-lite browser events. browser_event (002) was shaped for
-- flow<->tab correlation only; M7 also records blocked navigations and
-- needs to know when each event happened and where it pointed.
ALTER TABLE browser_event ADD COLUMN kind TEXT NOT NULL DEFAULT 'correlation'
	CHECK (kind IN ('correlation', 'nav_blocked'));
ALTER TABLE browser_event ADD COLUMN url TEXT;
ALTER TABLE browser_event ADD COLUMN ts_ms INTEGER NOT NULL DEFAULT 0;

CREATE INDEX idx_browser_event_ts ON browser_event (ts_ms);
