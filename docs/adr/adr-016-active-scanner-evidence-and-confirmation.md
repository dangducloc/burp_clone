# ADR-16: The active scanner is evidence-based, confirmed and budgeted

- Status: Accepted
- Date: 2026-11-12 (post-MVP backlog)

## Context

Everything the tool did until now *replayed* traffic a human had already sent
(Repeater, Intruder takes a template the user wrote, the chatbot's write tool
is one confirmed request). The scanner is the first component that decides on
its own to send **attack payloads** at a target. That raises three questions
the engine has to answer, not the UI:

1. **What may a payload do?** A scanner that tries `DROP TABLE` or an
   `rm -rf`-shaped command is not a *lighter* scanner, it is a different risk
   class. The backlog asked for a *lightweight* scanner.
2. **Who agreed to this?** An automatic tool that fires a hundred requests at
   a host because a page rendered a button is exactly the failure mode ADR-7
   exists to prevent. The M11 chatbot solved the same problem with a
   confirmation whose content is hashed into the audit log.
3. **How does it stay inside the engagement?** Scope enforcement already lives
   in the shared sender (ADR-9 tier 2). A scanner with its own socket would
   bypass it, and "the UI filters the list" is not enforcement.

Options considered for (1): a payload catalogue aiming at each class with
bypass variants (much higher false-positive noise and real risk of damaging a
target); or four checks whose payloads are *questions* whose answers are
unambiguous — a reflected token, a database error, a marker-host redirect, a
known file's content.

Options considered for (2): a confirmation dialog in the UI only (the engine
would still start a scan for anyone who can reach the API); an
interactive per-request approval (unusable at 30 requests, and it trains
people to click through); or a plan the caller must hash back.

Options considered for (3): relying on the manager's pre-check (a friendly
refusal, but one code path away from a bypass); or routing every probe through
`sendRaw()`, which is where the tier-2 block already lives.

## Decision

- **Four checks, evidence-based and read-only** (`engine/tools/scanner/checks.js`):
  `xss-reflect`, `sqli-error`, `open-redirect`, `path-traversal`. Each is a
  pure `detect(context)` → finding or null, so the detection logic is unit
  tested without a network, and each compares against a **baseline** (the
  unmodified request) so a page that always shows a SQL error is not reported
  as an injection. Evidence is a bounded excerpt, never a body dump.
- **Payload hygiene is enforced by a test**: no payload may contain `&`, `=`,
  `#` or whitespace, so splicing one into a query string or a form body cannot
  re-frame the request.
- **Two-step API, engine-enforced.** `POST /v1/scanner/plan` sends nothing and
  returns the plan plus `hash` (sha256 over the target, the insertion points
  with their byte ranges, and every step). `POST /v1/scanner/scans` requires
  that hash in `confirm_hash`; a mismatch is `409 confirmation-required` with
  the plan attached, and the accepted hash is written to
  `audit_log.confirmed_hash` under `scanner-start`.
- **A budget, not a rate.** A plan whose probes plus baseline exceed
  `max_requests` (default 200, hard cap 5000) is refused with the count in the
  message, so raising it is a deliberate act. Rate/concurrency/delay reuse the
  Intruder's pool.
- **One send path.** Every probe goes through `sendRaw()` with
  `source: "scanner"`: the tier-2 scope block, byte-exact flow storage, FTS
  text recording and the live bus apply unchanged. An out-of-scope target is
  refused before the first payload *and* by the sender.
- **Insertion points by byte offset** (`plan.js`): query parameters, form/JSON
  body values and the `Referer` header, never structural headers. Rendering a
  probe is a splice plus a `Content-Length` resync (ADR-2: the bytes are the
  truth), one point at a time, like Sniper.
- **Bookkeeping** (migration 012): `scan_job` (target, probed request,
  plan hash, checks/points/config as JSON, progress, baseline) and
  `scan_finding` (check, severity, point, payload, evidence, flow), unique per
  `(job, check, point, payload)` so a re-run cannot duplicate a hit.

## Consequences

- A finding is a fact with a receipt: the payload, the point, an excerpt and
  the flow id. Nothing is inferred from a status code alone — that is why the
  open-redirect check insists on the marker host in `Location` and the
  traversal check insists on file content.
- The scanner will miss things an aggressive scanner finds (no bypass
  variants, no payload chaining, no time-based SQLi). That is the point: the
  noise floor and the risk floor both stay low, and the four checks are the
  ones whose evidence stands on its own.
- `flow.source = "scanner"` needed no migration (the column has no CHECK), but
  the REST `source` enum had to learn the value.
- The plan hash is only as good as the plan: a caller that previews, changes
  `checks`, and starts again simply gets a different hash — the engine does not
  remember approvals, it verifies the plan it is about to run.
- Cancelling aborts in-flight probes at the socket (the Intruder's
  `AbortSignal`), so a scan stops in well under a second.
- Verified by `tests/scanner.test.js` (checks, plan, manager, REST, gates,
  cancel, dedup), `docs/demos/scanner-verify.mjs` (all four classes against a
  vulnerable origin), and a live run in the pinned Chromium: the UI's first
  attempt was refused `403 out-of-scope` exactly as designed, and after adding
  the scope rule the scan reported 6 findings with live progress and evidence.
