-- 024_passive_signature.sql: cross-flow passive dedupe (Phase 3 Stage 0.8).
-- Each finding carries a versioned stable root-cause signature
-- (check_id, signature_version, root_cause_key) derived deterministically
-- from stable rule/evidence fields — never from the free-text detail.
-- Occurrence provenance stays per (flow, check, detail) exactly as before.
-- Legacy rows keep the empty key and group per check_id.
ALTER TABLE passive_finding ADD COLUMN signature_version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE passive_finding ADD COLUMN root_cause_key TEXT NOT NULL DEFAULT '';

CREATE INDEX idx_passive_finding_root
	ON passive_finding (check_id, signature_version, root_cause_key);
