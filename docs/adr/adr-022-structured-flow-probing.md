# ADR-22: Structured flow probing keeps one write tool

- Status: Accepted
- Date: 2026-11-24

## Context

Live Chat testing exposed three failure modes when a small model wrote probes
with the M11 raw `send_request` contract:

1. A captured login page declared `POST /doLogin`, but the model copied an old
   synthetic `GET /doLogin` Repeater row and tested the wrong method.
2. It invented parameter names (`user_name`/`password`) instead of using the
   form's `uid`/`passw`.
3. Its hand-encoded base64 requests were frequently malformed (`HTMP/1.1`,
   missing blank lines, corrupted paths), so approved bytes failed before the
   scope check could matter.

The raw tool is still correct for arbitrary requests, but it is not the right
interface for "test this recorded form." Meanwhile, ADR-20 intentionally keeps
multi-step Agent tasks read-only; autonomy must not turn into unattended
writes.

## Decision

**Keep `send_request` as the only chat write tool, but give it two materialization
modes.**

- `mode: "raw"` is the existing M11 behavior: exact `request_b64` bytes.
- `mode: "flow_baseline"` names a recorded flow and one structured mutation:
  - `set_point` replaces one scanner insertion point by its stable id; the
    engine applies query/body/JSON-context encoding.
  - `set_form` selects a form parsed from the baseline response and rebuilds
    its real method, action, enctype and submitted fields, applying named
    value overrides.

A new read tool, `get_endpoint_context`, returns compact facts rather than raw
HTML: request insertion-point ids, forms, methods, actions, field names/types,
and whether ambient credentials exist. Captured field values stay out of model
context; the engine reads them from the immutable flow when it materializes a
probe.

The safety pipeline is unchanged and now stronger:

1. Materialize the final bytes from the baseline or raw input.
2. Hash the final bytes — not the mutation description.
3. Enforce Write mode and budget before the confirmation appears.
4. Park the exact bytes and show the existing confirmation card.
5. After approval, re-read mode/budget and compare the approved hash with the
   bytes about to be sent.
6. Send through the shared sender, which still owns ADR-9 scope enforcement.
7. Audit with the same `chat-write-*` actions and final-byte hash.

A cross-origin form action does not inherit Cookie/Authorization headers. A
baseline being `in_scope` is never treated as authorization for the final
mutated request.

## Alternatives rejected

- **A second `probe_flow` write tool.** It would duplicate gates and weaken the
  "one write tool" property from ADR-7.
- **More prompt instructions and raw base64.** This treats the symptom; the
  observed failures were structural.
- **Trusting the baseline flow's scope flag.** Scope must be checked against
  the final target in the shared sender, not the captured row.
- **Unattended Agent writes.** ADR-20's read-only boundary stays; this change
  only makes Chat's confirmed writes more reliable.

## Consequences

- Form probing no longer depends on the model correctly copying HTML semantics
  or producing valid base64.
- The model sees small structured context instead of full response bodies for
  this decision, which also conserves the tool-output budget.
- Phase 1 supports urlencoded forms and scanner insertion points only. Multipart
  bodies, chunked-body rebuilding, multiple simultaneous mutations and live
  discovery remain future work.
- `get_scan_plan` exposes the Scanner's evidence-based plan as a read-only
  context tool. `send_request` can then materialize one exact step with
  `set_plan_step`; the engine rebuilds and hash-verifies the plan, and the user
  confirms each wire request. It still never starts an unattended scan.
- `list_scan_jobs` and `get_scan_findings` close the loop: the model can read
  scanner progress and evidence-backed findings, but raw request bytes stay out
  of model context.
- Agent tasks remain read-only by construction; this ADR does not grant them a
  write tool.

Verified by `tests/chat-endpoint-context.test.js`, the new flow-baseline cases
in `tests/chat-write.test.js`, `tests/chat-scan-plan.test.js`, and
`tests/chat-scan-results.test.js`.
