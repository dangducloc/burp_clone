# ADR-39: Chain UX, the retest pack, and the offline deliverable (Stages 5–7)

- Status: Accepted
- Date: 2026-12-21 (Phase 3, Stages 5–7 — Gates 3F/3G/3H)

## Context

After Gate 3E the engine could run contract-gated chains, but everything
operator-facing lived in raw REST: no queue, no approval screen, no crash
resolution surface, and a confirmed case could only be retested by hand.
The final Phase 3 stretch needed: an operator UX for chains (Stage 5), a
retest pack that replays confirmed cases under their own contracts (Stage 6),
and a client-reviewable deliverable (Stage 7) — without turning any of it
into an unattended runner or leaking secrets across the egress boundary
(I-21).

## Decision

- **Chain UX (Stage 5).** The operator queue (`GET /v1/chains`, status
  filter, per-status step counts) and the one-screen approval display
  (target, mode, allowlists/deny list, budgets, limits, steps, BOTH hashes)
  are shared by the UI (`Cases → Chains`) and `bc chain`. Approval requires a
  typed acknowledgement — the UI wants the full plan hash typed back, the CLI
  wants a `--reviewed <prefix>` — plus explicit `--allow-write` /
  `--allow-probe` for nonzero budgets. Provenance (`channel=ui|cli`,
  approver, timestamp) is recorded and displayed WITH the Posture B caveat:
  local approval is procedural unless the approver credential sits outside
  the agent's reach. Unknown steps resolve only through the audited
  operator service; the UI never offers auto-retry. The case timeline shows
  the chain runs whose flows carry its evidence.
- **Retest pack (Stage 6).** `planRetest` is a recipe compiler: a confirmed
  case + its POC v1 template compile into a pending-approval chain run — a
  benign control replayed in-run (new `replay` identity mutation), N probe
  replays through a new `derive{poc_id}` step that materializes FRESH per
  repetition (rotating tokens re-extract per replay, I-27), and the Stage 2
  verdict step. The retest contract is the narrowest possible (one allowlist
  entry per planned route, budgets exactly equal to planned sends). `fixed`
  still requires a still-vulnerable positive control replayed on the same
  environment; a cross-origin control cannot even fly (the contract pins one
  origin). Broken/expired controls and missing baselines/expectations are
  typed plan-time refusals. Nothing sends before approval.
- **Deliverable (Stage 7).** The HTML report is self-contained: no scripts,
  strict CSP (`default-src 'none'`), print CSS, deterministic bytes for
  identical data, every dynamic string through the shared redact+escape
  pipeline, verdict provenance (rule id@version vs operator override) and
  per-flow request/response SHA-256s — raw bodies, cookies and credential
  headers never enter. The evidence bundle wraps the report, per-case
  redacted Markdown, POC v1 templates (placeholders only) and a manifest
  listing every file's SHA-256, signed with the operator's Ed25519 key
  (node:crypto, no new dependency; the key stays outside the bundle, the
  public key + fingerprint travel for offline verification). Without a
  configured key the manifest is explicitly labelled `integrity_only`. The
  LEAK CHECK (`detectSecrets` over final bytes — marker-aware) refuses the
  export when a secret shape survives: fail closed, no partial bundle.

## Consequences

An operator can supervise, approve, stop, resolve and verify chains from the
UI or the CLI; a confirmed case replays under its own approved contract with
the same rule semantics as the original verdict; a client can review and
verify the deliverable fully offline with zero script execution. Deferred:
elicitation-based approval (until an MCP client advertises it), a UI for
bundle export (CLI/REST is the documented path), and PDF output (print CSS
covers it).
