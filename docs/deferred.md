# Deferred work register

Deliberately postponed items with their **trigger conditions**. Nothing here
is a defect: each entry ships only when its trigger fires, and the decision
belongs to the role named in `Owner`. This register records the Phase 3 wrap-up
decisions (PLAN.phase3.md §7, ADR-37, ADR-39) as durable artifacts so the
"why not now" survives the session that made it.

| # | Item | Deferred because | Trigger to pick up | Owner | Reference |
| --- | --- | --- | --- | --- | --- |
| 1 | **Elicitation-based contract approval** (Stage 4.6 transport) | The primary deployment posture (Rev 4) is an operator-driven interactive agent (OpenCode/Claude Code) whose operator approves in their own terminal/UI — the UI/CLI fallback is complete, primary, and records the same provenance (channel, approver, contract+plan hashes, expiry). Elicitation needs an MCP client that actually advertises `elicitation` with active request context. | An MCP client that advertises elicitation becomes a primary operator surface; then wire `elicitInput` (accept → approved `channel=mcp-elicitation`, `human_verified=false`; decline/cancel/expiry → pending). | Operator + engine maintainer | PLAN.phase3.md §4.6, I-32, ADR-38 |
| 2 | **Pinned-model benchmark** (unattended-mode Gate 3D numbers) | The unattended deployment mode it measures is not shipped (ADR-37); measuring it now would produce evidence for a mode nobody runs. The harness is retained and production-wired. | A formal **unattended-mode proposal**: isolated container + pinned model/config; the proposal must run `tests/eval/` (main + held-out suites through `run-production.mjs`) under pinned configs before shipping. Operator credentials only (`BC_EVAL_LLM_*`, never committed). | Operator | ADR-37, `tests/eval/README.md` |
| 3 | **OS containment for code mode** (container/AppContainer/WSL) | ADR-36 locked the decision: residual risk + parent controls (Node `--permission` child, clean env, parent-owned sender/budget/audit) is the accepted posture; `node:vm` is documented as NOT a security boundary. Adding OS containment is a separate milestone with its own threat model. | A deployment where the code-mode child runs untrusted code beyond the operator's own session, or a documented SLO/incident that demands kernel-level isolation. | Operator + engine maintainer | ADR-36, `docs/code-mode.md`, I-30 |
| 4 | **PDF report engine** | The HTML report + bundle (Stage 7) carries strict CSP, print CSS and deterministic bytes; a PDF engine adds a dependency the plan forbids without a milestone proposal, and browsers print the report to PDF losslessly today. | A client deliverable that MUST be a byte-stable PDF artifact (e.g. a compliance template), proposed as its own milestone with the dependency approved. | Operator | PLAN.phase3.md §2 non-goals, `docs/report.md` |
| 5 | **100k-flow / 8h soak tuning** | Measurement after Stage 5 was required; optimisation only against a FAILED documented SLO. No SLO has failed: the 200-connection burst and History budgets still meet the Phase 2 numbers. | A measured SLO failure (p95 latency, memory with 10k flows, cold-start burst) recorded in a benchmark run, then a separate approved optimisation milestone. | Engine maintainer | PLAN.phase3.md §7, Phase 2 perf budget |

## Also retired (not deferred)

- **`spikes/p3_chain/`** — deleted 2026-12-22 after the Gate 3E production
  re-run superseded it; the evaluation harness graduated to `tests/eval/`
  (ADR-37). Not deferrable work — it is done.
