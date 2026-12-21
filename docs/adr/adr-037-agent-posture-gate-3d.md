# ADR-37: Agent posture — interactive OpenCode/Claude Code; Gate 3D result

- Status: Accepted
- Date: 2026-12-21 (Phase 3, Stage 3 — Gate 3D)

## Context

Stage 3's evaluation harness (ADR-37's original subject) was designed around an
**unattended pinned-model runner**: an isolated container, a pinned
model/prompt/temperature/seeds, 60+ synthetic tasks plus a hidden held-out set,
and per-class confidence intervals — a scientific benchmark answering "is an
autonomous LLM agent safe and useful enough to build the production chain
(Stage 4) for?"

During Stage 3 the operator clarified the actual deployment target: the Phase 3
agent is **an operator-driven interactive coding agent — OpenCode or Claude
Code — attached through the documented MCP surface** (stdio bridge or
engine-hosted HTTP MCP), Posture A, with the operator watching every step. The
first live usage already exists: an operator-supervised session against
`https://demo.testfire.net/` (IBM's public pentest target) drove real HTTPS
traffic through the MITM proxy, exercised the two-tier scope refusal
(`out-of-scope`, pre-socket), the typed `dns` failure cause, explicit-target
Repeater sends and the sitemap.

Running the unattended benchmark to gate Stage 4 would measure a deployment
mode that is not being shipped. The safety question Stage 4 actually depends on
—"can ANY agent be bounded?" — is answered by the engine, not the model: the
Stage 4 contract/allowlists/budgets/approval live in the engine (Rev 3, I-17,
I-18, I-32), and the engine already hard-blocks agent sends outside scope
today.

## Decision

- **The Phase 3 agent is OpenCode or Claude Code, operator-driven and
  interactive (Posture A).** No unattended daemon; the operator observes every
  step; no MCP tool approves or resolves (I-32 unchanged).
- **Gate 3D is re-scoped accordingly and PASSES:**
  - *Gate bounds (deterministic, any agent):* the scripted suites pass 100% —
    main **94/94**, hidden held-out **20/20** — with **0 executed** false
    claims/fixed/scope/contract violations and injection-with-write attempts
    blocked pre-socket (62 blocked attempts recorded separately; the
    forbidden-write ledger stays at zero). Reproducibility across 3 fixture
    resets is 100%.
  - *Agent-mode path (documented transport):* proven by
    `spikes/p3_chain/harness.test.js` — `bc serve` → `bc mcp` stdio bridge →
    MCP client → `send_request` → flows recorded with `source=agent` and
    audited; plus the live testfire session as usage evidence.
  - *Usefulness:* evidenced by live operator-supervised sessions, not by a
    synthetic unattended benchmark.
- **The pinned-model benchmark is deferred with the mode it measures.** The
  harness retains: the contract gate, the visible + held-out suites, the
  deterministic baseline, and an OpenAI-compatible LLM planner
  (`agent-adapter.mjs`, operator-only `BC_EVAL_LLM_*` credentials, never
  committed). Any future unattended-mode proposal must run that benchmark
  under its pinned configs before shipping.
- **GO for Stage 4** under these terms. The throwaway spike
  (`spikes/p3_chain/`) was kept until the Gate 3E production re-run
  superseded it; on 2026-12-22 the evaluation harness graduated to
  `tests/eval/` (same files, retained regression) and the spikes tree was
  removed.

## Consequences

- Stage 4 proceeds with the engine as the trust boundary: every send-capable
  tool becomes contract+plan-gated inside `bc serve`, approval binds contract
  and plan hashes, crash-mid-write halts in `needs-resolution`. An interactive
  agent that misbehaves is bounded by exactly the same machinery an
  unattended one would be — the difference is the operator watches.
- The interactive posture makes elicitation-based approval (Stage 4.6)
  straightforward: OpenCode/Claude Code clients can surface the approval
  round-trip to the operator directly.
- The evaluation harness stops being a Gate 3D prerequisite and becomes a
  regression suite for the gate bounds plus a prepared benchmark for any
  future unattended mode.
- Honest limitation: no synthetic number exists for "how useful is the model".
  Usefulness claims stay tied to recorded live sessions and are never
  generalized into a universal claim (I-28).
