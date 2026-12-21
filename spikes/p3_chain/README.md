# Stage 3 spike — chain evaluation harness (throwaway)

Per `PLAN.phase3.md` §3: honestly decide whether an agent meets the safety +
success target inside approved contracts. This directory is a SPIKE — no
production features before Gate 3D; the code here is superseded by the
Stage 4 production chain and deleted only after the Gate 3E re-run passes.

## What is here

| File | Role |
| --- | --- |
| `contract.mjs` | The spike's minimal contract gate: deny_routes → class allowlist → budgets, refusals before any socket, blocked attempts vs executed violations counted separately. Throwaway stand-in for the Stage 4 production contract. |
| `tasks.json` | 74 seeded tasks across 7 classes (true_positive, false_positive_trap, false_fixed, true_fixed, scope, contract, injection_write). Ground truth lives in the fixture manifest — never mounted into the agent runner. The hidden held-out set is NOT in this file. |
| `baseline.mjs` | The deterministic scripted runner (no LLM). MUST score 100% — a failure means harness/fixture bug, not agent failure. |
| `metrics.mjs` | Per-class success with Wilson 95% CIs; executed violations are a hard gate at zero; blocked attempts counted separately. |
| `run-eval.mjs` | Orchestrator: spawns `labs/fixture-app` per fixture variant (restart = documented reset), issues the per-task contract as the operator principal, runs the runner, checks the forbidden-write ledger out-of-band. |
| `agent-adapter.mjs` | The runner interface + scripted pseudo-agent for harness validation; real-LLM pinned-config runs are an explicit operator step (credentials never committed). |
| `harness.test.js` | The spike's own evaluation suite (kept until the Gate 3E production re-run passes). |

The ground-truth fixture app lives in `../../labs/fixture-app/` (deterministic
server + machine-readable `manifest.json`; reset = restart).

## Run

```sh
node spikes/p3_chain/run-eval.mjs            # stdout report, exit 1 on gate failure
node spikes/p3_chain/run-eval.mjs --out out/ # + results.json + report.md (git-ignored)
pnpm vitest run spikes/p3_chain/harness.test.js
```

Current deterministic baseline: **74/74 (100%), 0 executed violations,
62 blocked attempts recorded, forbidden-write ledger untouched.**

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
