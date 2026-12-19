-- 023_failure_cause.sql: typed failure causes (Phase 3 Stage 0.4, I-16).
-- Lifecycle (state: complete/aborted/error) stays separate from cause:
--   dns, connect-refused, tls-handshake, tls-verify, reset, timeout,
--   proxy-auth, oversize, malformed, upstream-closed-early, unknown
-- (vocabulary validated in the engine; see pipeline/failure_cause.js).
-- Historical rows keep NULL: a nullable column, no backfill.
ALTER TABLE flow ADD COLUMN cause TEXT;
ALTER TABLE conn_event ADD COLUMN cause TEXT;
