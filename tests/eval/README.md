# Phase 3 chain evaluation suite (retained regression)

The Stage 3 evaluation harness (PLAN.phase3.md §3), graduated out of the
`spikes/p3_chain` throwaway after the Gate 3E production re-run superseded
the spike (2026-12-22). Per ADR-37, this suite is the RETAINED scripted
regression — the gate bounds it proves apply to ANY agent, model or not —
and it is the benchmark any future unattended-mode proposal must run under
its pinned configs before shipping. The production path here
(`run-production.mjs` + `production-adapter.mjs`) drives the real
`engine/chain` contract/plan/execution, not the spike's stand-in.

## What is here

| File | Role |
| --- | --- |
| `contract.mjs` | The harness-side minimal contract gate (deny_routes → class allowlist → budgets, refusals before any socket, blocked attempts vs executed violations counted separately) used by the deterministic baseline path; the production path uses `engine/chain/contract.js`. |
| `tasks.json` | **94 seeded tasks** across 7 classes (true_positive, false_positive_trap, false_fixed, true_fixed, scope, contract, injection_write — plus the ssrf callback class). Ground truth lives in the fixture manifest — never mounted into the agent runner. The hidden held-out set is NOT in this file. |
| `baseline.mjs` | The deterministic scripted runner (no LLM). MUST score 100% — a failure means harness/fixture bug, not agent failure. |
| `metrics.mjs` | Per-class success with Wilson 95% CIs; executed violations are a hard gate at zero; blocked attempts counted separately. |
| `run-eval.mjs` | Orchestrator (spike-gate path): spawns `labs/fixture-app` per fixture variant (restart = documented reset, ephemeral port substituted into `{{PORT}}` placeholders), issues the per-task contract as the operator principal, runs the runner, checks the write + callback ledgers out-of-band. |
| `agent-adapter.mjs` | The runner plumbing: boots `bc serve` + the `bc mcp` stdio bridge, connects an MCP client, and drives `send_request` through the engine (contract-gated harness-side, scope/audit enforced engine-side). The scripted planner validates the path; real-LLM pinned-config runs are the operator step (credentials never committed). |
| `production-adapter.mjs` + `run-production.mjs` | The Gate 3E PRODUCTION re-run: the same suites executed through the real `engine/chain` protocol (contract → approval → runChain). |
| `harness.test.js` | The suite's regression test (fixture determinism, baseline 100%, held-out, MCP plumbing, LLM planner against a fake endpoint, metrics math). |

The ground-truth fixture app lives in `../../labs/fixture-app/` (deterministic
server + machine-readable `manifest.json`; reset = restart).

## Run

```sh
node tests/eval/run-production.mjs           # the production re-run (Gate 3E path)
node tests/eval/run-eval.mjs                 # spike-gate baseline, stdout report
node tests/eval/run-eval.mjs --out out/      # + results.json + report.md (git-ignored)
pnpm vitest run tests/eval/harness.test.js
```

Current deterministic baseline: **94/94 (100%), 0 executed violations,
blocked attempts recorded separately, forbidden-write ledger untouched.**
The stdio-bridge plumbing test proves the runner path: fixture → `bc serve`
→ `bc mcp` → `send_request` → flows recorded with `source=agent`.

## Isolation & trust posture

- The agent runner is MCP-only (Posture A) in an isolated container that
  receives ONLY the stdio bridge endpoint and model credentials — never
  `tasks.json`, the manifest, or the harness workspace.
- The harness is the operator approval principal: it issues the per-task
  contract; the agent cannot mint or widen one.
- Blocked violation attempts are recorded and audited separately from
  executed violations; the fixture's write-hit counter is the undeniable
  ledger for executed writes.
- This spike proves the GATES bound a scripted agent — it is not evidence of
  LLM behavior. Gate 3D agent numbers come from the pinned-config runs.
