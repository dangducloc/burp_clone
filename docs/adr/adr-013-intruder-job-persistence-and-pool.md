# ADR-13: Intruder job/result persistence and the worker pool over the shared sender

- Status: Accepted
- Date: 2026-10-29 (shipped with M9)

## Context

The Intruder is the first tool that fires *many* requests at a target instead
of one. That changes three things the Repeater never had to solve.

1. **Where does an attack live?** A job is not a flow. It has a template, a
   payload plan, a mode (Sniper/Pitchfork), a worker configuration and a
   lifecycle (running → paused → done/cancelled/error). Every individual
   request *is* a flow, but the job needs its own home so the UI can list
   attacks, reopen them, and survive a restart.
2. **How does it send?** The plan's hard rule is one send path: Intruder must
   reuse `sendRaw()`/`sendOne()` in `engine/pipeline/sender.js`, because that
   is where the ADR-9 tier-2 scope hard block, byte-exact flow storage, FTS
   text recording and the live WS bus meet. A private Intruder socket would
   bypass the scope block and stop recording flows.
3. **How does it stop?** "Cancel stops in under ~1 second" is impossible with a
   pool that only checks a flag between requests — in-flight requests would
   still wait out their timeout. The sender needed an abort signal.

Options considered for (1): store the job as a JSON blob in `flow_text` (no
migration, but no queryable columns and no foreign key to the results);
store every result as a flow and derive the job by grouping (the job's
template, config and processors have nowhere to live); or two tables with a
job row plus a result row per request.

Options considered for (3): a "stop after the current request" flag (simple,
but the cancel lands as slowly as the slowest request); closing the sockets
from outside the sender (the sender owns the sockets, so this would mean
reaching into it); or an `AbortSignal` that the sender honours.

## Decision

Two tables (migration 004): `intruder_job` (state, mode, resolved target,
base64 template, position count, config/processors/payloads as JSON, baseline
length, progress counters) and `intruder_result` (one row per request: seq,
position, payload, `flow_id` FK, status, response length, diff, matched flag,
extracted text, error). Results reference their flow, so the History view still
shows exactly what was sent, and the job row references nothing, so a job
survives a restart.

The Intruder is a *worker pool over the shared sender*, not a second send
path: `engine/tools/intruder/pool.js` owns the concurrency, delay and rate
limits, and every request goes out through `sendRaw()` with
`source: "intruder"`. Scope is checked twice — once in the manager, so an
out-of-scope job is refused with a clear error instead of failing request by
request, and once in the sender, which is the actual enforcement point.

The shared sender gained an `AbortSignal` option. On abort the socket is
destroyed immediately, `sendOne()` throws `AbortedError`, and the flow ends
with state `aborted` — not `error`, because an aborted request was never
answered and calling it an error would misreport what happened.

Rendering a template re-frames the request: `syncContentLength()`
(`engine/http/serializer.js`) recomputes the Content-Length header, because a
payload almost always changes the body length and a stale length makes the
origin server wait for bytes that never arrive.

The grep filter is applied to the **whole** raw response — status line,
headers and body — the same scope as Burp's "Grep - Match". The body alone
is not enough: DVWA's login form answers a good login with "302 → index.php"
and a bad one with "302 → login.php", with an empty body either way, so a
body-only grep cannot tell the two apart.

## Consequences

- Every Intruder request is a first-class flow: History, FTS search and the
  scope badge all work on attacker traffic without special cases.
- Jobs and results survive a restart; the in-memory pool does not. A job that
  was running when the process died stays `running` in the database — M10
  should sweep those on startup.
- The baseline is an ordinary request of the same template rendered without
  payloads, so the diff compares like with like.
- Tool-path traffic does **not** run match & replace rules or intercept, the
  same as the Repeater: the tool path means "send these bytes as written",
  and a body-rewriting rule would fight the payload substitution. The
  baseline stays deterministic because it is the same template without
  payloads.
- The pool is deliberately small and boring: no dependency, no queue
  library, no async iterator trickery — a fixed set of workers pulling from a
  shared index, a pause gate, and a token-bucket rate limiter.

## Postscript (2026-11-12): Cluster Bomb

The `mode` vocabulary was known to be provisional ("vocabularies that will
grow ... are validated in zod at the API boundary, because changing a CHECK
means rebuilding the table", 004's header). Adding **Cluster Bomb** to the
backlog paid that debt: one payload set per position, every combination fired,
the last position cycling fastest. The plan was the easy part
(`planRequests` gained a branch); the schema was not.

Migration 010 rebuilds `intruder_job` to widen the CHECK. SQLite's documented
recipe toggles `PRAGMA foreign_keys` around a table rebuild, but that pragma is
a no-op inside a transaction and `applyMigrations` wraps every migration in
one — so 010 orders its statements to stay safe with foreign keys ON: copy the
jobs into a new table, stash the results in an unconstrained staging table
(`DROP TABLE` runs an implicit DELETE that would fire `intruder_result`'s
`ON DELETE CASCADE`), drop the old child before the old parent, rename the new
job table into place, recreate the result table against the final name, and
move the stashed rows back. `tests/store.test.js` seeds a real pre-010 database
(replaying migrations 001–009 into a temp directory), runs 010 on it, and
asserts the rows survive, the wider CHECK accepts `clusterbomb`, and the
rebuilt foreign key still cascades.

Lesson for the next vocabulary change: prefer a lookup table or a plain
vocabulary column over a CHECK on values that the backlog is expected to
extend.
