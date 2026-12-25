# ADR-35: Conclusion semantics — verdict records, versioned rules, POC v1

- Status: Accepted
- Date: 2026-12-21 (Phase 3, Stage 2)

## Context

Case Files (ADR-32) stored the verdict as a free-text column on
`investigation` with no provenance: nothing distinguished a rule-derived
conclusion from an operator's guess or an agent's claim, a single probe run
could be reported as `fixed`, and there was no way to say "inconclusive" as a
first-class outcome. Phase 3 needs conclusions that match reality
(Rev 3: "`confirmed`/`fixed` come only from verdict rules and operator
overrides are recorded `verdict_source=operator`"), and every retest route
(`PATCH /v1/cases/:id`, UI edit, `record_retest`) was able to write the
verdict directly.

## Decision

- **Structured verdict records (migration 028).** `case_verdict` keeps the
  full history: `verdict` (`draft|confirmed|inconclusive|fixed|changed`),
  `verdict_source` (`rule|operator`), `rule_id`/`rule_version` (null for
  operator overrides), `verdict_reason`, `verified_by`, `plan_ref`/`run_ref`
  (Stage 4 fills them), `inputs_json` (the evidence flow ids the rule
  consumed), `invalidated_ms`, and `environment_fingerprint`. The newest row
  is the current one, mirrored into `investigation.current_verdict_id` plus
  the legacy free-text column — both written **only** by the verdict service
  (`engine/cases/verdict.js`); `verdict` was removed from the repo-level
  patchable columns so no route can bypass the service.
- **Provenance is honest.** Legacy `vulnerable` retest outcomes map to
  `draft` (never confirmed/fixed by migration or by the service); legacy
  free-text reads are labelled `verdict_source=legacy`, unverified. An
  operator override requires a reason for `confirmed`/`fixed`, is audited
  `case-verdict`, and is never labelled rule-derived. An agent-supplied
  `record_retest` verdict is an operator-labelled override with
  `verified_by=agent` — visible, audited, and never rule-derived. MCP gets
  `list_verdict_rules` (read-only) and deliberately no tool that records or
  promotes verdicts.
- **Rules are deterministic and versioned** (`engine/cases/rules.js` +
  `evaluate.js`). `response-differential@1` requires a benign control, N
  identical normalized probe repetitions (default 3, cap 10), and a declared
  status/marker expectation; fewer or disagreeing repetitions yield
  `inconclusive` (flaky is an execution outcome in the reason, not a
  verdict), a control that lights up is "broken", and length-only
  differences can never confirm because the rule concludes only on the
  declared expectation. The `fixed` variant refuses outright — no verdict
  row at all — unless a positive control is still vulnerable on the same
  stable environment fingerprint (target + rule + role fingerprints + scope;
  session metadata such as time and run ids is excluded).
- **Normalization before diffing.** CSRF/token form values, Set-Cookie and
  bearer-style tokens, ISO/RFC-1123/unix timestamps, UUIDs, long hex and
  base64 shapes are replaced with `<dyn>` before comparison
  (`engine/cases/normalize.js`); raw bytes are never modified.
- **Reproducibility runner (2.4).** `runRepetitions` fires the same probe N
  times through the shared sender — every repetition is an explicit send
  charged to the network budget, failures are never auto-retried — and
  compares status + normalized evidence; disagreement is `flaky` and blocks
  a claimed confirmation (the service records `inconclusive` with the
  refusal reason instead).
- **POC format v1 (2.3) is a template artifact** (`poc_template`, separate
  from the raw `repeater_poc` hand-off): method/scheme/host/port/path,
  static headers, base64 body, declared role name and derived-value
  placeholders (`{{name}}` extracted engine-side from the newest
  control-response evidence by RE2 rules). Credential headers with literal
  values are refused at build time (`poc-credential-inline`); dot segments
  are refused. Canonical SHA-256 (sorted keys) covers the template — no
  materialized values exist inside it, so the hash is stable across token
  rotation. Materialization resolves roles and re-extracts derived values on
  every call, only inside the engine; its sole Stage 2 egress is parking raw
  bytes for the trusted UI Repeater (`POST /v1/pocs/:id/to-repeater`,
  audited `poc-to-repeater`, sends nothing).
- **False-claim guards (2.5).** Evidence deletion (bulk, clear-all, or
  scope-prune, all through the REST surface) marks the current rule-derived
  verdicts stale (`invalidated_ms` + audited `case-verdict-invalidated`) —
  imported verdicts whose evidence did not travel are born invalidated.
  Exports state the verdict provenance (rule id@version or operator override
  + reason) and the stale flag.
- **Path mutation (2.6).** `set_path` joins `set_point`/`set_form` in
  `mutate_flow`: per-segment percent-encoding of reserved/non-ASCII
  characters, query bytes preserved, dot segments (raw or percent-encoded),
  fragments, backslashes and control characters refused, and the scope is
  re-checked against the new path before anyone can park or send the bytes.
  Path segments are exposed as `path.<n>` insertion points in
  `mutate_flow`/`get_endpoint_context` (metadata only, never values).
- **Snapshot format v4.** `case_verdict` and `poc_template` merge with
  investigation-id remapping; v0–v3 snapshots stay importable (the new
  tables are lenient through format v3 and import as zero rows).

## Consequences

- A conclusion can now be traced end to end: which rule at which version,
  over which linked flows, on which environment fingerprint, or which
  operator with which reason — and invalidated when its evidence disappears.
- The engine (not the model, not the UI) is the only path to
  `confirmed`/`fixed`; the cost is that honest manual conclusions must carry
  a reason, and a flaky reproduction refuses a claimed fix instead of
  recording it.
- Verdict history grows with every evaluation, including inconclusive
  results; that is deliberate — a refused promotion is evidence too.
- Rule evaluation runs only on engine/operator surfaces (REST
  `POST /v1/cases/:id/evaluate`, later Stage 4 `verdict` chain steps); the
  agent can read the catalog but cannot run a rule or mint a conclusion.
- OS-level containment, approved contracts, and materializer mutation
  handles remain out of scope here (Stage 4); the POC replay path still
  requires an approved contract before it can send anything.

## Amendment (2026-12-25): rule catalog expansion — out-of-band and DOM classes

`response-differential@1` can only conclude on bytes inside the HTTP response
body. Two confirmed finding mechanisms live outside it, so the catalog gains
two confirm-only rules dispatching on `rule.class`:

- **`oast-interaction@1` (class `oob`).** Confirms an out-of-band finding from
  OAST callbacks. Probe flows pair 1:1 with the OAST token ids planted in them
  (`probe_flow_ids` / `oast_token_ids`); every probe token must draw at least
  `min_interactions` (default 1, cap 10) callbacks at or after the probe
  flow's `ts_ms`, inside optional `window_ms`. Paired benign control flows and
  `control_oast_token_ids` must stay silent — any callback on a control token
  is a broken control. Unknown-token callbacks never count; tokens are never
  reused across probes and controls in one evaluation. Evaluators live in
  `engine/cases/rule_oast.js`, shared helpers in `engine/cases/rule_shared.js`.
- **`dom-sink@1` (class `dom`).** Confirms a DOM XSS finding from recorded
  `dom_sink_event` rows. Probe flows and linked sink events
  (`dom_sink_event_ids`, which must be linked case evidence like flows) are
  correlated by `flow_id` link or canonical page/frame URL equality; every
  probe repetition must match at least one sink event satisfying the declared
  `expectation` (`sink` required, optional `contains`), default
  `min_repetitions` 3 (cap 10). Controls must show no matching sink signal.
  Evaluator lives in `engine/cases/rule_dom.js`.

Both classes are confirm-only: `evaluateFixedRule` refuses them
(`fixed-unsupported-for-rule-class`). `verdict` chain steps accept the new
evidence-id parameters (`oast_token_ids`, `control_oast_token_ids`,
`dom_sink_event_ids`), validate that the referenced rows exist at plan time
(`unknown-oast-token`, `unknown-dom-sink-event`), and attach the OAST
interaction / DOM sink event rows as `proof` evidence on the case. OAST
tokens are not evidence-linkable rows, so unlike `dom_sink_event` they carry
only an existence check, not a case-link check.
