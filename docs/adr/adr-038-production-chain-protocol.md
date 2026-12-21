# ADR-38: The production chain protocol — contract-gated execution with write-ahead intent

- Status: Accepted
- Date: 2026-12-21 (Phase 3, Stage 4 — Gate 3E)

## Context

Gate 3D (ADR-37) proved the engine-side gate bounds any agent. Stage 4 had to
turn the throwaway spike into a production protocol where an agent can plan
and run a bounded investigation-to-attack chain without any path opening a
socket outside an approved contract — and where a crash mid-send is an
operator-resolvable state, not a mystery.

## Decision

- **The run contract is the only authority for agent traffic**
  (`engine/chain/contract.js`): a pinned origin, a host scope that can only
  narrow, canonical `METHOD ^route$` allowlists per class (read/write/probe)
  with deny-first, default-zero write/probe budgets, and lab-mode
  classification per hop (resolve + pin; link-local/cloud
  metadata/multicast/unspecified always denied; IPv4-mapped normalized;
  public refused without an operator-configured lab target). Canonical JSON
  is SHA-256 hashed; the approval binds contract hash + plan hash; no
  mid-run widening — a change is a new run.
- **Typed plans only** (`engine/chain/plan.js`): observe / derive / send /
  compare / attach / verdict; parameters resolve to recorded data or prior
  step ids; raw bytes never bypass the materialiser (I-33). All
  send-capable tools are contract+plan-gated inside the engine.
- **Write-ahead intent** (`engine/chain/store.js`): step → `intent` + budget
  charge + `chain-send-intent` audit commit in ONE SQLite transaction before
  any socket. A crash between intent and terminal commit is reconciled to
  `unknown` with the run in `needs-resolution`; later steps never run;
  nothing auto-retries; the operator resolves succeeded/failed/abort with a
  mandatory reason (audited) and resume never duplicates steps.
- **Gating on every materialized request and redirect hop**: deny routes →
  class allowlist → default-zero budgets → lab classification; refusals
  never open a socket and are audited `chain-refused`.
- **Approval is operator-only** (UI/CLI, channel + approver + hashes + expiry
  recorded; elicitation deferred until an MCP client that advertises it is
  the primary surface — the UI/CLI fallback is primary under the Rev 4
  posture). No MCP tool approves, denies or resolves (I-32).
- `chain_run`/`chain_step` are session state: excluded from snapshot merges
  — authorization never travels.

## Consequences

The agent gets durable, resumable, audited bounded execution; the operator
keeps a single approval point with honest provenance. The runner is
synchronous within a tool call (no background daemon survives engine
shutdown), which bounds parallelism but matches the interactive Posture A
deployment. The Stage 3 evaluation suites re-run on the production protocol
at 100% with 0 executed violations.
