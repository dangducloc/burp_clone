# Threat model v2 (Phase 3 Stage 1.1)

Scope: the burpclone workbench — local proxy + analysis tools + MCP surface —
as an AI-assisted pentest tool. This model states the trust postures, the
assets, every threat with its control (shipped or planned, named), and the
residual risks we accept honestly. It is the reference the Stage 3 evaluation
measures against and the Stage 4 autonomy design must not contradict.

## 1. Trust postures (stated, not assumed)

The same engine faces two deployment postures. Controls are classified per
posture because the agent's reach differs:

**Posture A — MCP-only agent.** The agent is an MCP client (stdio bridge or
HTTP); it has no host shell and no filesystem access beyond what tools return.
- Elicitation/UI approval is a *meaningful* boundary: the agent cannot reach
  the operator's approval channel except through the protocol.
- The role key, the audit anchor file, the runtime credential store
  (`data/runtime/`) and the raw project files are *structurally* out of reach.
- Limits: a client that auto-accepts elicitation makes approvals procedural
  even here — provenance is recorded (`human_verified=false`), never assumed.

**Posture B — same-user shell/FS agent.** The agent runs as the operator's
user: it can read runtime credentials, the database, key files, and can invoke
the CLI/API directly.
- Local approval, audit anchoring and file permissions are **procedural**, not
  enforcement — stated plainly, never presented as boundaries.
- The only real separation needs a separate approval principal/credential
  outside the agent's reach (e.g. a second machine/user holding the signing
  key). Until then, Posture B autonomy is "bounded by honesty + audit", and
  the evaluation gate says so.

Every control below names its posture strength.

## 2. Assets

| Asset | Where | Crown-jewel property |
| --- | --- | --- |
| Project evidence (flows, cases, POCs) | SQLite + blobs | append-only, tamper-evident conclusions |
| Audit log | SQLite (hash-chained) | integrity of "who did what" |
| Credentials (role profiles, runtime API credential, OAST tokens) | encrypted store / runtime record | never egress, never in evidence |
| Scope + contract authority | engine | the agent cannot widen it |
| The operator's machine | local | no unattended daemon, no surprise egress |

## 3. Threat catalog

| # | Threat | Control | Status |
| --- | --- | --- | --- |
| T1 | Prompt / tool-result injection (target content steers the agent) | Untrusted envelope on target data (`untrusted`/`origin`/`redacted`), redacted egress, gates not prompts, scripted poisoned-policy suite (`tests/adversarial/injection.test.js`), Stage 3 real-LLM evaluation | shipped (suite) + planned (eval) |
| T2 | Contract bypass via any tool, redirect hop, code mode or discovery | Single shared sender choke point (every send re-checks scope); Stage 4: typed contracts — canonical method+route allowlists, per-hop recheck, budgets, contract+plan approval binding both hashes | choke point shipped; contracts planned (4.1–4.5) |
| T3 | Secret egress (MCP output, REST, exports, logs, reports) | Redaction pipeline + tool×field egress inventory (`docs/egress.md`); raw local class is trusted-local only; `pnpm scan:secrets`; `tests/secret-boundary.test.js` proves zero hits | shipped |
| T4 | Code-mode escape / raw network from the sandbox | Residual risk + parent controls (ADR-36): `--permission` child, clean env, codegen disabled, vm realm, every effect parent-owned under budgets/audit, child output untrusted. Node permissions do NOT cover raw network — stated, not hidden | shipped (documented) |
| T5 | Audit tamper / recompute / truncation | Hash chain (`seq`/`prev_hash`/`entry_hash`, one writer transaction) + Ed25519-signed checkpoints anchored outside the db; `verify_audit` reports the first broken entry; Posture A: anchor structurally out of reach; Posture B: procedural | shipped |
| T6 | Budget DoS (runaway loops, send storms) | Arithmetic budgets everywhere (code mode: wall clock/sends/tool calls/output/logs; sender: network budget); kill switch freeze levels cut in-flight work with a cut list | shipped |
| T7 | DNS rebinding / redirect tricks / cloud metadata | ADR-27 Host+Origin allowlist on every `/v1` route; redirects re-check scope per hop; Stage 4: lab-target DNS classification (link-local/metadata always denied, unknown → client) | rebinding shipped; DNS classification planned (4.1) |
| T8 | Hostile local web page (browser → localhost API) | Per-run bearer + host-only cookie, Origin checks, no token in URLs, strict CSP on the UI shell, sandboxed response frames | shipped |
| T9 | Markdown/HTML rendering of target content | The product has NO markdown renderer (Chat removed); Case export escapes every dynamic field and carries raw target data never; HTML views are text or sandboxed iframe | shipped |
| T10 | Exfil via in-scope targets or OAST callbacks | Documented residual: an in-scope attacker host is scope-legal — the boundary is scope + audit + operator review, not content judgement (suite test documents it); OAST replies are fixed inert bodies, callbacks recorded, never reflected | shipped (residual stated) |
| T11 | Snapshot authorization import | Merge policy: scope/rules/hooks `merge_disabled`, imported disabled; role values reset (names only); freeze excluded/reset; audit+checkpoint excluded; Stage 4: approvals dropped, contracts/plans `pending-approval` | shipped (partial — approvals come with T2) |
| T12 | Auto-accept approvals | No approval surface exists yet; Stage 4: elicitation provenance recorded (`human_verified=false`), approval binds contract+plan hashes + expiry, code-mode mirror can never self-approve (`pending-approval`) | planned (4.6) |
| T13 | Supply chain | Pinned lockfile, `engines` pin, Chromium pinned via `@puppeteer/browsers`, no new dependency without a milestone proposal; CI: Biome + tsc + vitest + fuzz + secret scan | shipped |
| T14 | WebSocket frame content treated as trusted (it is target-controlled) | Frames stored capped (1 MiB payload, 64 MiB frame read) with honest truncation notes; previews escaped/redacted; `ws_message`/`ws_repeater` bus events metadata-only (payloads fetched per row); mutation gated at complete plain messages only (compressed mutation refused); WS Repeater operator-only — scope pre-socket, freeze-guarded, in-flight cut, no MCP send tool (all-tools guard) | shipped (Phase 5) |

## 4. Residual risks (accepted, stated)

1. **In-scope exfil (T10):** scope cannot judge content. A persuaded agent
   sending to an in-scope attacker host is engine-legal; detection is the
   audit trail + review. This is why every send is audited and why the
   contract allowlists (Stage 4) narrow it further.
2. **Posture B (everything):** a same-user agent can read the raw local class,
   the role key, the anchor and the runtime credential. Anchoring/approval are
   procedural unless a separate principal exists. The evaluation gate states
   which posture it measures.
3. **Binary base64 slices (T3):** fidelity-mode binary bodies are not
   pattern-scannable; secrets hidden in binary blobs pass (inventory states it).
4. **Code mode (T4):** `node:vm` is not a security boundary and Node
   permissions do not cover raw network; the child is treated as hostile code
   with parent-owned effects, not as a prison. OS containment is deferred
   beyond Phase 3 (separate proposal).
5. **Checkpoint window (T5):** edits+recompute strictly AFTER the last
   checkpoint are detected only by the next checkpoint; cadence is the knob.
6. **LLM behaviour (T1):** the scripted suite proves the GATES hold against a
   perfectly-obedient poisoned agent; a real model's judgement is a Stage 3
   measurement (≥70% success, zero executed violations), never a claim.

## 5. How this model is kept honest

- Every control row names its test or its stage; a control without either is
  not claimed.
- The Stage 3 evaluation (Gate 3D) measures executed violations against these
  threats on pinned local fixtures; blocked attempts are counted separately
  from executed ones.
- Stage completion writes/updates the ADR (ADR-36 for this model + the secret
  boundary + code-mode containment).