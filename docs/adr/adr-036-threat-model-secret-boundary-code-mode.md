# ADR-36: Threat model v2, secret boundary, and code-mode containment

- Status: Accepted
- Date: 2026-12-20

## Context

Phase 3 turns burpclone into an accountable-autonomy workbench: conclusions
must be evidence-grade, and a bounded agent may run the investigation-to-attack
chain inside an operator-approved contract. Three decisions had to be locked
before the autonomy work, and all three are Stage 1 deliverables of
[PLAN.phase3.md](../../PLAN.phase3.md):

1. **What is the security model?** The old model (ADR-7 guardrails, ADR-9
   scope, ADR-26 code mode) described a Chat product that no longer ships. The
   agent surface is now MCP, the trust question is sharper (is the agent
   MCP-only or same-user shell?), and the threats include injection, secret
   egress, audit tamper, contract bypass and supply chain.
2. **Where do secrets live?** Raw wire bytes, replay templates and shared
   evidence have different fates; without named classes and an inventory,
   "redact the output" is a slogan, not a boundary.
3. **What containment does code mode get?** ADR-26 already stated `node:vm` is
   not a security boundary and Node permissions do not cover raw network. The
   plan asked to lock the posture: OS containment, or residual risk + parent
   controls.

Options considered for (3): container/WSL/AppContainer containment (strong,
but a new dependency surface, platform matrix, and packaging burden — and it
still would not make `run_code`'s *effects* safe, because the effects travel
through the parent's own tools); versus residual risk + parent controls (the
effects stay parent-owned, budgeted and audited; the child is treated as
hostile code, never as a trusted component).

## Decision

1. **Threat model v2** is published at [docs/threat-model.md](../threat-model.md):
   two explicit trust postures (A: MCP-only — elicitation and the anchor are
   structural boundaries; B: same-user shell — anchoring and approval are
   procedural unless a separate principal exists), a 13-row threat catalog
   naming the control and its test/stage for each row, and six accepted
   residual risks stated plainly. The evaluation gate (3D) measures executed
   violations against it; blocked attempts are counted separately.
2. **Secret boundary = three artifact classes** (raw local / replay templates +
   opaque handles / redacted evidence) with a tool×field **egress inventory**
   ([docs/egress.md](../egress.md)). MCP output, audit, reports, logs and
   exports carry redacted evidence only; raw bytes stay trusted-local. The
   redaction pipeline (`engine/tools/redact.js`) masks secret SHAPES (credential
   headers, bearer tokens, URL userinfo/query tokens, password-like fields,
   Luhn-valid PANs, provider key prefixes, operator custom patterns) and leaves
   a visible marker; false-positive policy is narrow-and-over-mask-friendly.
   Role profiles are name-only outside the encrypted store, and the sender is
   their sole consumer.
3. **Code-mode containment is residual risk + parent controls — NOT an OS
   sandbox.** The child keeps `--permission` (no fs/child/worker), a clean env,
   codegen disabled, and a fresh vm realm; every effect (sends, DB writes,
   exports) stays parent-owned under contracts, budgets and audit, and all
   child output is treated as untrusted. This **updates ADR-26** (same
   direction, now a locked Stage 1 decision with escape tests in
   `tests/code-mode-escape.test.js` and the spawn-spec contract exported for
   testability). OS containment stays deferred beyond Phase 3 unless separately
   proposed and approved.

## Consequences

- **Easier:** one honest security story (postures + catalog + residuals) that
  the Stage 3 evaluation and the Stage 4 contract design both reference; the
  secret boundary is testable per surface (`tests/secret-boundary.test.js`,
  `pnpm scan:secrets`) instead of per-incident; code mode stays dependency-free
  and cross-platform.
- **Harder:** redaction is a view transformation — tools must keep applying it
  to new output fields (the inventory is the checklist; a new tool without an
  inventory row is a review miss). Posture B remains procedural — autonomy
  claims must state their posture, and the honest exit ramp (Gate 3D) stays.
- **Accepted:** binary base64 slices are not pattern-scannable; the checkpoint
  window after the last checkpoint; in-scope exfil is engine-legal (audit +
  review is the detection); a same-user agent can read the anchors.