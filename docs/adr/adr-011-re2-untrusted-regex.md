# ADR-11: RE2 for every regex that runs on target-controlled data

- Status: Accepted
- Date: 2026-10-24 (shipped incrementally with M4 validation, completed in M5)

## Context

The engine compiles user-authored regexes and runs them against strings a
target server fully or partially controls: request paths, hostnames, header
values, whole raw messages. With JavaScript's backtracking `RegExp`, a pattern
like `(a+)+$` over a 40-byte adversarial path hangs the single-process event
loop — one request freezes the proxy, the API, and the UI (ADR-1's trade-off).
The plan therefore promised RE2 for all untrusted-data regex by M5.

Options considered:

1. Keep `RegExp` and cap input sizes only. Rejected: the size cap protects
   against big buffers, not exponential backtracking on small ones.
2. Offload regex to `worker_threads` with timeouts. Rejected: keeps the DoS
   surface (workers can be exhausted), adds latency to the hot path, and RE2
   gives a stronger guarantee for less code.
3. Compile every untrusted-data regex on `re2` (RE2, linear time, no
   backtracking) and validate at the API boundary so invalid patterns are
   rejected before they are stored. Chosen.

## Decision

- Match & replace rules (`engine/pipeline/rules.js`) and scope rules
  (`engine/pipeline/scope.js`) compile on RE2 (`re2` npm binding). Scope was
  migrated from `RegExp` in M5; both now share the same guarantee.
- The REST API validates patterns with the same engine that will run them
  (`isValidRuleRegex` / `isValidRegex`), so what zod accepts is what the
  pipeline can execute. RE2's missing features (lookahead, backreferences)
  are rejected at entry, not discovered mid-capture.
- Messages are converted with `latin1` round-trips (1:1 byte mapping), so
  rewrites stay byte-exact (ADR-2) despite RE2 operating on strings.
- `Content-Length` is recalculated when a replacement changes the body length.
- A size cap (1 MiB) still applies before any regex runs — RE2 is linear but
  not free.
- Invalid patterns that reach the pipeline anyway (e.g. disabled then
  hand-edited in the DB) are skipped defensively, never break capture.

## Consequences

- Catastrophic backtracking is structurally impossible on the regex paths
  that touch target data; the e2e suite asserts a classic ReDoS pattern
  finishes instantly.
- Rules lose lookaheads/backreferences — acceptable for a security tool where
  predictability beats expressiveness; users get a clear 400 at rule creation.
- One native dependency (`re2`) in the engine; pinned and built via pnpm
  `onlyBuiltDependencies`.
- FTS search and parser internals are unaffected (no regex on raw target data).
