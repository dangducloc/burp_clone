-- 027_role_profile.sql: named role profiles (Phase 3 Stage 1.7).
--
-- A role profile is a named set of credential headers the operator
-- configures ONCE (CLI/UI); the sender is the sole consumer. Values are
-- encrypted at rest with the local role key (data/roles/key — documented
-- local protection only, NOT a same-user-attacker boundary). The fingerprint
-- is an HMAC under that key: non-reversible without it, and stable for
-- "is this the role I configured?" checks. Outputs/plans/evidence/snapshots/
-- logs carry the NAME (+ fingerprint) only.
--
-- cipher "" is the unconfigured sentinel: snapshot merges import NAMES with
-- values reset (merge_reset_runtime pattern) — an imported project's roles
-- stay inert until the operator configures them.
CREATE TABLE role_profile (
	name TEXT PRIMARY KEY,
	cipher TEXT NOT NULL DEFAULT '',
	fingerprint TEXT NOT NULL DEFAULT '',
	header_count INTEGER NOT NULL DEFAULT 0,
	created_ms INTEGER NOT NULL,
	updated_ms INTEGER NOT NULL
);