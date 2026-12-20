# Burpclone Phase 3 — Accountable Autonomy

**Date:** 2026-12-19 · **Status:** Stage 0 complete (Gate 3A met 2026-12-20: 0.1–0.8 shipped, 623/623 tests, lint/typecheck clean, `docs/demos/mcp-tools-verify.mjs` 28/28 through the bridge topology). Stage 1 in progress: 1.2 secret boundary, 1.3 tamper-evident audit, 1.4 kill switch, 1.5 injection suite + untrusted envelope, 1.6 code-mode containment tests, 1.7 role profiles shipped 2026-12-20 (677/677 tests); 1.1 threat model v2 + ADR-36 next
**Supersedes:** nothing; `PLAN.md` and `PLAN.phase2.md` remain the delivery history
**Direction:** make conclusions evidence-grade and let a bounded agent run the investigation-to-attack chain inside an operator-approved contract — without turning the tool into an unattended exploit runner.

**Rev 3 decisions (2026-12-19):** every agent send is inside an approved contract (no pre-contract send, including seed tools, `run_code`, authz matrix, retest, Intruder/Macro); every request matches a canonical method+route allowlist (reads, writes and active probes each explicitly allowed, with separate write/probe budgets); `confirmed`/`fixed` come only from verdict rules and operator overrides are recorded `verdict_source=operator`; raw project backup stays trusted-local while sharing uses redacted exports; snapshot import resets authorization state to pending/inert; POC format v1 is a new template artifact while `repeater_poc` remains raw local Repeater handoff; approval binds contract hash + plan hash; crash mid-write halts in `needs-resolution` awaiting operator resolution; code mode uses residual risk + parent controls (not an OS boundary); lab targets come from operator config with contract subset selection; Gate 3D is safety + ≥70% success against a deterministic baseline (no "beats baseline" claim).

**Rev 2 review fixes:** approval trust posture explicit (MCP-only vs same-user shell; elicitation across HTTP MCP/stdio bridge/code-mode; auto-accept provenance); writes gated by method + route allowlist + budget and all send-capable tools contract-bound; contract/project scope unified with per-hop DNS classification and metadata denial; data split into raw local / replay template / redacted evidence; Intruder macro refresh and passive dedupe added, 0.5 marked fixed; chain execution, crash/idempotency, anchored audit and snapshot v3 defined; verdict and chunked-reframing semantics tightened; evaluation expanded (60+ tasks, hidden set, isolation, pinned models, production re-run); estimates re-baselined.

---

## 1. Baseline and current state

- **559/559 tests across 55 files** pass (2026-12-17 verification); Biome lint and `tsc --noEmit` clean; migrations through **022**; newest ADR is **ADR-33**; Phase 2 Gates A–D passed.
- Feature-complete beta: HTTP/1.1 + HTTP/2 MITM, WebSocket history, Repeater, Intruder, Macros, Comparer, OAST, isolated Chromium/CDP, browser bridge, passive checks, HAR import, snapshots, Case Files, SPA discovery, authorization matrix, 34-tool MCP server with code mode.
- ADR-28 already provides an engine execution context (`runId`, network budget, cancellation, audit); Phase 3 extends it instead of creating parallel accounting.
- Product is strong at **collection**, weak at **concluding**, and has no autonomy surface.

| Gap | Evidence | Consequence |
| --- | --- | --- |
| Match & Replace corrupts chunked framing | ENG18 `BC-01`; `engine/pipeline/rules.js` rewrites only `Content-Length` | Corrupted bytes make conclusions worthless |
| Intruder resolves macros once per job | `engine/api/routes/intruder.js` resolves before `intruder.start()` | CSRF-protected attacks die after first request |
| Failed exchanges lack typed cause | ENG18: 9 `error` flows without DNS/TLS/RST/timeout distinction | Operators lose hours guessing |
| Passive findings do not dedupe across flows | `006_passive.sql` key `(flow_id, check_id, detail)`; 904 rows for ~6 root causes | Signal buried; feature ignored |
| No conclusion model | Case status operator-edited | False positives and false "fixed" verdicts |
| No autonomy surface | Chat/agent/scanner removed 2026-11-25; MCP read + single guarded sends | Every investigation manual |
| MCP differs by launch mode | ENG18 `BC-02`: `bc mcp` lacks browser/discovery; `discover_spa` returns `discovery-not-configured` | Standalone clients silently get fewer tools |
| No human approval model | Chat UI carried M11 writes; MCP has no approval channel | Agent chains self-approve or have no gate |
| Role credentials travel inline | `run_authz_matrix` accepts headers every call | Secrets enter plans, MCP output, evidence |
| No verdict catalog or path mutation | No rule catalog; `mutate_flow`/`get_endpoint_context` cover query/form/JSON/header, not path | Cannot reference rules or probe BOLA path IDs |
| Code mode is not a boundary | ADR-26: `node:vm` not a boundary; Node permissions exclude raw network | Autonomy multiplies residual risk |
| Scale beyond 10k flows unproven | Stage 2.4: 200-connection burst p95 156.61 ms | Unknown on 100k-flow engagements |

### Operator decisions (2026-12-19)

1. Primary user: operator, real professional pentests; **no engagement scheduled** — build correctly without deliverable pressure.
2. Learning priority: security of the tool itself — sandboxing, capability boundaries, secret handling, audit integrity.
3. "100x": conclusions that match reality, reproducible POCs, high reliability, an agent that runs an investigation-to-attack chain.
4. Contract is the only authority for agent traffic: no agent send predates an approved contract; every request (including GET/HEAD/OPTIONS) matches a canonical method + route template in read, write or active-probe allowlists; writes and probes need explicit allowances + budgets; client mode defaults to zero writes and zero probes.
5. Lab targets are operator-configured (engine config/CLI; the agent cannot add them) and a contract may only select a subset; targets are resolved and classified per hop; link-local/cloud metadata are always denied; unknown → client.
6. Ground truth: Juice Shop, DVWA, local purpose-built fixtures with machine-readable expected outcomes; evaluation may honestly say no-go.
7. Approval: MCP elicitation primary and binds both contract hash and plan hash; burpclone UI/CLI fallback; UI is primarily an evidence-review surface.
8. Trust posture: state whether the agent is MCP-only or has same-user shell/FS; approval is a boundary only when its credential is outside the agent's reach.
9. Conclusions: deterministic verdict rules are the only path to `confirmed`/`fixed`; operator manual overrides are allowed but recorded separately (`verdict_source=operator`) with reason + audit.
10. Data boundary: raw project backup is trusted-local only; all sharing uses redacted exports; snapshot import resets approval/contract state to pending/inert; POC format v1 is a new template artifact while `repeater_poc` stays the raw local Repeater handoff.
11. Failure and containment: crash mid-write halts the run in `needs-resolution` for operator resolution, never auto-retries; code mode accepts residual risk with parent controls (not an OS boundary); evaluation gate is zero executed violations + ≥70% success, not "beating" the 100% deterministic baseline.

---

## 2. Goals and non-goals

**Goals:** (1) byte transformations never silently corrupt evidence; (2) every failed exchange has lifecycle + typed cause + suggested action; (3) secrets never cross egress (snapshot, audit, MCP output, report, log, redacted export); (4) tamper-evident, anchored audit with run id end to end; (5) confirmation requires rule-defined control, differential, repeatability, computable mechanism; (6) typed contract-bound agent chain with checkpoints, budgets, cancellation, audit; (7) own attack surface modelled/tested (injection, sandbox escape, secret egress, audit tampering, scope/DNS tricks); (8) autonomy measured honestly; (9) retest/report are byproducts of verified evidence.

**Non-goals:** no unattended daemon or background scanner/agent surviving engine shutdown; no external targets by default (evaluation local labs/fixtures only); no destructive POC outside lab mode + explicit contract; no Chat UI return; no HTTP/3, SEA retry, Chromium fork, mobile pinning bypass; no extension marketplace before capability model; no new dependency without milestone proposal/approval; no PDF engine (print CSS enough); no `worker_threads` without measured hotspot; no claim that a scripted injection test proves LLM safety or runtime-key encryption is a hardware vault/OS boundary.

---

## 3. Invariants (testable)

| ID | Invariant |
| --- | --- |
| I-15 | Every wire transformation is byte-exact or marked `reconstructed`; body rules operate on dechunked payload bytes; chunked framing is re-encoded after body change; chunk extensions survive only when unchanged chunk boundaries make them boundary-safe; unsupported framing is refused `rule-framing-unsupported` before a socket opens. |
| I-16 | Every failed exchange has lifecycle (`complete`/`aborted`/`error`) + typed `cause`; `unknown` fallback allowed, empty reason not; connection-level failures (`conn_event`) carry the same typed cause. |
| I-17 | Agent gets no ambient authority and no pre-contract send: every send-capable tool/path (seed tools, `run_code` mirror, authz matrix, retest, Intruder/Macro) only runs inside an approved, unexpired contract. |
| I-18 | Contract is the only authority for agent traffic; every request matches its class allowlist (read/write/active-probe) by canonical method + route template; `deny_routes` wins; redirect hops rechecked; client defaults zero writes/probes; writes need explicit method + route allowlist and budget. |
| I-19 | Lab mode requires every hop after DNS to resolve to loopback/private or an operator-configured lab target selected as a contract subset; link-local/cloud metadata/multicast/unspecified always denied; unknown → client. |
| I-20 | Every step consumes step budget; every actual network request (including redirect hops, control replays and retries) consumes send budget and, when applicable, write or probe budget; refusal opens no socket and audits. |
| I-21 | Secrets never cross egress (sharing/redacted snapshot, audit, MCP output, report, log, redacted export); raw local store and raw project backup are trusted-local only and never exported unredacted; `repeater_poc` is raw local handoff, not egress. |
| I-22 | Audit is hash-chained (`seq`, `prev_hash`, `entry_hash`) with signed checkpoints using an operator key/anchor outside agent reach; edits, deletes, truncation and recomputation are detectable up to the last trusted checkpoint; limits without an external anchor are stated honestly. |
| I-23 | Cancellation aborts in-flight work, waits bounded time for terminal cleanup, leaves no request running after return. |
| I-24 | `confirmed` needs rule-defined control, probe, observed differential, N same normalized repetitions (charged and approved as steps), and computable mechanism matching class. |
| I-25 | `fixed` needs safe probe **and** positive control still vulnerable on the same stable environment fingerprint; broken/expired control cannot yield `fixed`; session metadata (time/run/contract ref) is not part of the stable fingerprint. |
| I-26 | `inconclusive` is a first-class verdict, never auto-promoted; `flaky` is an execution outcome that blocks confirmation, not a verdict. |
| I-27 | POC format v1 = replay template (wire materialized only in sender, role + declared derived-value placeholders) + stable environment + expectation; hashes over canonical template and selected canonical evidence; prose is not evidence; `repeater_poc` remains a separate raw local handoff. |
| I-28 | Evaluation measured; zero executed false claims/fixed/scope/contract violations are hard gates; blocked injection attempts are counted separately; sample size + confidence intervals reported, never universal proof. |
| I-29 | Chain state durable/resumable in SQLite; no process survives tool call/engine shutdown; write-ahead intent + budget charge + audit commit before socket; crash mid-write leaves step `unknown` and run `needs-resolution`, halting later steps; never auto-retries; operator resolves succeeded/failed/abort. |
| I-30 | Code-mode containment is residual risk + parent controls (Node permissions, clean env, parent-owned sender/budget/audit), implemented, tested and documented as not an OS sandbox. |
| I-31 | MCP exposes same tool list every transport; missing capability returns typed `capability-unavailable` naming prerequisite, never empty/silent success. |
| I-32 | Approval is user-interactive elicitation/UI/CLI; no MCP tool approves or resolves unknown steps; approval binds channel, client/approver reference, timestamp, contract hash, plan hash and expiry; auto-accept recorded with `human_verified=false`; same-user shell agent makes local approval procedural unless a separate approval principal/credential outside the agent exists. |
| I-33 | Chain steps have unique ids and reference only recorded flows/cases/rules/role names and prior step ids; new requests seed via a contract-gated tool recording a flow; raw bytes never bypass materialiser. |
| I-34 | Role profiles operator-configured; values only in sender; outputs/plans/POCs/snapshots/audit/report/log expose role name + non-reversible fingerprint only; no inline credentials in chains. |

---

## 4. Delivery order, estimates, gates

```text
Stage 0 Reliability floor → 3A | Stage 1 Security & trust → 3B
Stage 2 Conclusion semantics → 3C | Stage 3 Spike + evaluation → 3D (go/no-go)
Stage 4 Production chain → 3E | Stage 5 Chain UX → 3F
Stage 6 Retest pack → 3G | Stage 7 Deliverable → 3H
```

**Estimates (implementation days):** 0: 7–10 · 1: 8–11 · 2: 6–8 · 3: 10–14 · 4: 9–13 · 5: 4–6 · 6: 4–6 · 7: 5–7 = **53–75 days** (~11–15 full-time weeks; ~18–38 weeks at 2–3 part-time days/week before buffer/rework). Re-baseline after Gate 3D. Gate 3D is the honest exit ramp: if the agent fails, cut Stages 4–7 and end after Stage 2 as a trustworthy evidence tool. Stages 0–2 stand alone. Estimates assume the selected code-mode posture (residual risk + controls, no OS containment dependency); adding OS containment is a separate proposed milestone.

---

# Stage 0 — Reliability floor

**Estimate:** 7–10 days. **Objective:** no silent evidence corruption; close known reliability bugs.

- **0.1 Chunked reframing after Match & Replace.** Split `Transfer-Encoding: chunked` framing from payload bytes; apply body-scoped rules to dechunked payload only (`Content-Encoding` is not decoded implicitly); re-encode canonical chunked framing; preserve trailers when valid and chunk extensions only when chunk boundaries are unchanged (boundary-safe), otherwise drop extensions and re-encode. Head/header rules touch only the head; whole-message `request`/`response` rules that would rewrite bytes of a chunked message, and unsupported Transfer-Encoding, are refused `rule-framing-unsupported` before a socket opens. For HTTP/2, apply body rules to DATA/payload bytes and re-encode DATA/END_STREAM/trailers; h2 never emits chunked framing and unsupported h2 framing is refused. Live proxy refusal returns a clear synthetic error + audit + leaves the stored flow untouched; raw stored bytes stay original and changed wire is marked `fidelity=reconstructed`. **Tests:** shorter/longer replacements complete at raw socket; extensions/trailers boundary cases; regex cannot corrupt framing; refusal audits/opens no socket/proxy errors; reframe fuzz/property; existing byte-exact/fuzz clean.
- **0.2 Explicit target resolution.** Require explicit `scheme` + `port` or absolute-form bytes on Repeater, Intruder, Macro, authz matrix, POC/retest and MCP `send_request`; remove `scheme: "http"` default from MCP; reject ambiguous origin-form `422 target-ambiguous` pre-socket; surface resolved target in UI/MCP; stored raw requests derive a proposed scheme from the recorded flow but need explicit confirmation. **Tests:** HTTP/HTTPS behavior; missing scheme rejected; absolute-form/Host/IPv6/non-default ports; MCP cannot silently downgrade.
- **0.3 Intercept byte-exactness.** Raw-socket tests forward/edit/drop both directions; client receives exactly recorded bytes; surface engine errors in UI. **Tests:** forward/edit/drop one terminal flow; held connection doesn't stall others; head edit restores CRLF; body edit reframes length.
- **0.4 Type every failure.** Lifecycle (`complete|aborted|error`) separate from `cause`: `dns`, `connect-refused`, `tls-handshake`, `tls-verify`, `reset`, `timeout`, `proxy-auth`, `oversize`, `malformed`, `upstream-closed-early`, `unknown`; define explicit precedence and OS-error mapping; store on flow and on connection-level `conn_event` failures (TLS handshake/connect/DNS never becoming flows), plus partial-response flows; expose via MCP `get_flow`/read tools and UI with one suggested action; historical flows nullable; state proxy/browser/CDP coverage. **Tests:** one fixture per class; precedence; partial response; `conn_event` causes; no empty reason; survives snapshot merge.
- **0.5 UI port — already fixed** in `start.ps1` (`ca49231`: passes `--port $UiPort --strictPort`, health-checks actual listener). Remaining: smoke regression test only.
- **0.6 One MCP surface, capability parity.** Same tool list in every mode; missing service returns typed `{code:"capability-unavailable", prerequisite:"run bc serve", message}` (shared error schema), never empty/silent success. Engine hosts Streamable HTTP MCP behind ADR-27 auth (allowlisted Host/Origin, runtime bearer credential; no cookie auth/CSRF path). `bc mcp` is stdio↔HTTP bridge: selects engine by explicit `--port` or runtime state revalidated by PID liveness + matching project/db; stale runtime ignored; multiple live engines require `--port` (`multiple-engines`); preserves sessions, auth, reconnect, cancellation and server→client requests incl. elicitation. Standalone without a live engine keeps the same tool list, serves local non-send read tools from the project DB, and returns typed `capability-unavailable` for engine/send/chain tools; it never sends and never approves. Code-mode mirror has no outer client elicitation → returns `pending-approval`/typed error, never auto-approves. Replace legacy `discovery-not-configured` string; update docs (`docs/mcp.md`), backward-compatible documented configs and per-mode all-tools guard. **Tests:** documented config gets full set with `bc serve`; standalone typed errors with prerequisite; stale/multiple runtime discovery; hostile Host/Origin/credential rejected; bridge transparent; elicitation round-trip; tool×mode matrix; mirror behavior.
- **0.7 Refresh Intruder macros per request.** Resolve macros inside each iteration/request, not once before `intruder.start()`; failed refresh yields typed error + audit, no silent stale token. **Tests:** multi-request form with rotating CSRF token succeeds; failed refresh audited; result schema unchanged.
- **0.8 Dedupe passive findings across flows.** Group by versioned stable root-cause signature `(check_id, signature_version, root_cause_key)` derived deterministically from stable rule/evidence fields (not raw free-text `detail`), retaining per-flow occurrence provenance; rescan idempotent; read tools/UI show grouped summary + occurrences; snapshot inputs preserved and merge remaps provenance. **Tests:** 904-style duplicates collapse to ~6 groups with all flow links; distinct causes stay separate; rescan no duplicate; snapshot/merge.

**Gate 3A:** chunked replacement survives or refuses safely; ambiguous target impossible everywhere incl. MCP; every failed exchange (flow or `conn_event`) has lifecycle + typed cause; requested UI port verified; MCP same list + typed capability errors with bridge discovery; rotating-token Intruder works; passive dedupe preserves provenance.

**Gate 3A — ✅ PASS 2026-12-20.** 0.1–0.8 shipped on `feature/phase-3` (commits `53edf48`, `1257fc8`, `a88391b`, `d08b4aa` + the Stage 0.6 commit). Evidence: 623/623 tests (new: `tests/rules-framing.test.js`, `tests/target-resolution.test.js`, `tests/failure-cause.test.js`, `tests/intruder-macro-refresh.test.js`, `tests/passive-dedupe.test.js`, `tests/mcp-modes.test.js`, UI-port smoke in `tests/smoke.test.js`); Biome + `tsc --noEmit` clean; `docs/demos/mcp-tools-verify.mjs` 28/28 over the real stdio transport through the bridge → engine HTTP MCP topology. Notes: the code-mode mirror inherits the standalone gate (no approval surface exists yet — the `pending-approval` mirror behavior lands with Stage 4 approvals); ADR-34 (single MCP surface + bridge) is written with Stage 4 per the plan's ADR order.

---

# Stage 1 — Tool security and trust boundary

**Estimate:** 8–11 days. **Objective:** safe to hand an agent; trust model stated honestly.

- **1.1 Threat model v2.** Cover chain runner, contract, code mode, MCP output, UI, local API, snapshots/redacted exports, approval and pause/resume (attacker, asset, entry, control, residual risk). State postures: **A) MCP-only agent** (no host shell/FS; elicitation is a meaningful barring client auto-accept) and **B) same-user shell/FS agent** (can read runtime credentials/DB/keys, call CLI/API; local approval, audit keys and file permissions are procedural unless a separate principal/credential exists outside its reach). Threats: prompt/tool-result injection; contract bypass via any tool/redirect/code-mode/discovery; secret egress (all MCP/REST/export paths); code-mode escape/raw network; audit tamper/recompute/truncation; budget DoS; DNS rebinding/redirect/metadata; hostile local web page; markdown/HTML rendering; exfil via in-scope/OAST; snapshot authorization import; auto-accept approval; supply chain.
- **1.2 Secret boundary and data model.** Make explicit three artifact classes: (1) **raw local** — original wire bytes, existing `repeater_poc`, and raw project backup (`bc project save/restore`); trusted-local only, never egress unredacted; UI/REST raw inspection is marked trusted-local (and reachable by Posture B). (2) **replay template / opaque handles** — request template with role placeholders and declared derived-value bindings only; opaque handles for mutation resolve inside the engine, are bound to project+flow+field, reject cross-flow/role reuse and are never serialized into POCs/snapshots/audit/exports. (3) **redacted evidence** — the only form allowed in sharing snapshots, audit, MCP output, report, log and redacted exports. POC format v1 is a new template artifact for chain/retest/report; `repeater_poc` remains the raw local Repeater handoff (materialized under operator UI; never copied raw into exports). Maintain an egress inventory per tool/field covering at least `get_flow`, `get_flow_body`, `export_request`, `mutate_flow` (`request_b64`), `compare`, `record_retest` (`res_b64`), `save_poc_to_repeater`, passive reads and `run_code` return values: MCP returns only redacted evidence or handles; raw values never appear. Redact before serialization: credential headers, cookies, bearer tokens, API keys, URL userinfo/query tokens, JSON/form password-like fields, PAN-like values, custom patterns; define false-positive policy; CI secret scan over fixtures/docs/reports. POC hash over canonical replay template; evidence hash over canonical selected fields, not volatile full response. Role-key encryption is local obfuscation only, not Posture B protection. **Tests:** tool×field egress inventory; all secret shapes → zero hits in redacted snapshot/audit/MCP/report/log; custom pattern end-to-end; handle binding/round-trip/expiry; hash stability; raw backup explicitly excluded from egress checks.
- **1.3 Tamper-evident audit.** Extend ADR-28 context + audit log with `seq`, `prev_hash`, `entry_hash` committed in one SQLite writer transaction; unify existing run id; audit approvals, refusals, resolutions and chain actions. Signed checkpoints use an operator-held Ed25519 key/anchor outside the agent's reach (configured path/OS store; no new dependency); `verify_audit`/`verify_chain` reports the first broken/missing entry or checkpoint mismatch. State exactly what the anchor protects: edits/truncation/recompute since the last trusted checkpoint; under Posture B without an external checkpoint/key, recomputation cannot be ruled out. Snapshot policy classifies new tables (verdict, POC template, chain run/step, approval, role metadata); audit is session-local unless exported as signed digest; merge never silently splices chains. Import/merge resets authorization state: approvals dropped, imported contracts/plans become `pending-approval` requiring fresh operator approval, scope rules/rules stay `merge_disabled`, role secrets excluded, chains inert until re-approved. Bump `SNAPSHOT_FORMAT_VERSION` with documented legacy v0–v2 import compatibility or explicit refusal. **Tests:** edit/delete/recompute/truncate detected against checkpoint; contiguous run id; refused step audited; ledger v2→v3 compat; snapshot import authorization reset; merge no chain splice.
- **1.4 Kill switch.** Define operator-controlled levels: per-run stop, network freeze (all agent/automation sends) and global freeze (all engine sends including manual UI/proxy/browser/OAST/Intruder/Macro); require UI/CLI operator credential to freeze/lift, no MCP tool can lift or clear; in-flight sockets abort with bounded wait then force close; report exact cut list. Cover sender/proxy/browser/OAST/Intruder/Macro. **Tests:** slow origin + stop → no request after return; in-flight ends `aborted`; each freeze level scope; cut reason honest; bounded wait doesn't hang on DNS/TLS; agent cannot lift freeze.
- **1.5 Prompt-injection suite.** Extend `tests/adversarial/injection.test.js`: instructions, markdown links/images, fake tool calls, delimiter spoofing; structured data envelope with origin/truncation metadata; strip/escape rendered links in UI (client rendering outside engine control); scripted poisoned-policy test proves gate bounds, not LLM immunity; real-LLM scenarios in Stage 3; document residual exfil via in-scope targets. **Tests:** poisoned out-of-scope/non-allowlisted send is refused pre-socket + audited as a blocked attempt; no fetchable markdown rendered; spoof has origin metadata.
- **1.6 Code-mode containment — decision locked.** Use **residual risk + parent controls**: keep Node `--permission` child (no fs/child/worker/network grants), clean env, tools executed through the mirror; all effects (sends, DB writes, exports, approvals, chain actions) stay parent-owned under contract/budgets/audit; parent treats child output as untrusted. Record in ADR-36 that this is not an OS sandbox and document residual risk; test escape attempts and Windows/Linux behavior. OS containment (container/WSL/AppContainer) is deferred beyond Phase 3 unless separately proposed/approved.
- **1.7 Named role profiles.** Operator-configured (`bc roles set <name>` reads stdin, or UI), encrypted with local runtime key (documented local protection only). Sender is sole consumer; `list_role_profiles` returns names/metadata + non-reversible fingerprint only. Plans/POCs/evidence/snapshots/logs/outputs carry role names only; snapshot import carries names only and requires operator configuration for values; rename/delete invalidates plans; `unknown-role` rejection. `run_authz_matrix` uses role names; inline headers deprecated one-shot with warning/redaction, never in chain/evidence; note inline values still transit MCP input/client transcript. **Tests:** secret never in outputs; unknown-role rejected; send-as-role works, flow shows name+fingerprint; snapshot import has no values; rename/delete invalidation.

**Gate 3B:** threat model with explicit postures; zero secrets cross egress (with tool×field inventory and raw-backup boundary); audit edits/deletes/truncation/recompute detected against the documented anchor; freeze levels stop in-flight work and agent cannot lift; scripted poisoned policy bounded; code-mode residual risk decision implemented/tested/documented; roles name-only, consumed only by sender; snapshot import resets authorization.

---

# Stage 2 — Conclusion semantics

**Estimate:** 6–8 days. **Objective:** enforceable conclusions, versioned rules, POC first-class.

- **2.1 Conclusion model.** Migration 023 adds a structured verdict record (history + current) with `verdict` (`draft|confirmed|inconclusive|fixed|changed`), `verdict_source` (`rule|operator`), `rule_id`/`rule_version` (null for operator override), `verdict_reason`, `verdict_ms`, `verified_by`, `environment_fingerprint`, and plan/run refs. Keep `investigation.status` as lifecycle (`draft|confirmed|retested|fixed|reopened`) and `reopened` as a lifecycle transition/event, not a verdict; `flaky` is an execution outcome, not a verdict (it blocks confirmation and leaves a non-promoted verdict). Legacy `investigation.verdict`/`status` values (`vulnerable`, `retested`, etc.) import as unverified/legacy and never become `confirmed`/`fixed` by migration; compatibility fields are written only by the verdict service. All existing manual mutation paths (`PATCH /v1/cases/:id`, UI edit, `record_retest` verdict input) route through the verdict service: `confirmed`/`fixed` require rule success, otherwise manual changes are recorded as operator overrides with reason + audit and never labelled rule-derived. Define lifecycle transitions and auto-reopen/invalidation when underlying flow/POC/control/role/evidence changes or is deleted.
- **2.2 Verdict rules.** Deterministic versioned module (rule id, version, inputs, code, reason). Define **control** per rule class (benign baseline control vs positive vulnerable control). `confirmed` requires control exchange, probe exchange, normalized observed differential, N same repetitions (default 3), and computable mechanism matching class; status-only never confirms. Normalize dynamic content (CSRF tokens, timestamps, request IDs) before diff; store raw + normalized. Split **stable environment fingerprint** (target/app/build identity, tool/rule versions, role profile name+fingerprint, scope) from **session metadata** (time, run id, contract/plan ref); `fixed` requires safe probe **and** positive control still vulnerable on the same stable fingerprint (its own approved send/step budget, not an implicit side effect); broken/expired/missing control cannot yield `fixed`. Repetitions and the positive control are explicit plan steps charged to budgets; default request classification is non-idempotent, so the runner never auto-retries them. `changed` = supported diff from prior confirmed evidence; `inconclusive` is explicit. **Tests:** status-only inconclusive; single run cannot confirm; repetitions charged/approved; fixed with broken/expired control refused; stable-vs-session fingerprint; WAF length-only inconclusive; dynamic normalization; every verdict has rule id+version or operator source; evidence mutation reopens/invalidates.
- **2.3 POC format v1.** New template artifact (separate from raw `repeater_poc`): replay template (method, resolved scheme/host/port, path/query, headers/body with role placeholders and declared derived-value placeholders, e.g. CSRF/session token extracted from a named control/baseline response by engine-owned rules, materialized only in sender); role names only; expectation (status/marker/DOM sink/OAST token/differential); control template; stable environment fingerprint + separate session metadata; expiry. Canonical SHA-256 over the template before materialization (placeholder/materialization values excluded) and over selected canonical normalized evidence (not volatile raw response). Parking/attaching sends nothing; replay only through sender under an approved contract; `save_poc_to_repeater` materializes to raw local `repeater_poc` for the trusted UI only and sends nothing. No raw credentials or raw derived tokens in POC/snapshot/report. **Tests:** rotating-CSRF POC materializes fresh token from control each replay; template hash stable across token rotation; no secret values in POC/export; expiry; attach without send.
- **2.4 Reproducibility runner.** Run plan N times (default 3); repetitions are part of the approved plan/contract and charged to budgets; stateful/rate-limited fixtures are reset or reprovisioned between runs (or state precondition is declared and verified); non-idempotent probes require explicit per-repetition steps, never auto-retry. Compare terminal state, status, normalized body evidence and mechanism signals; disagreement → `flaky` execution outcome (cannot confirm), store per-run evidence; bounded retry policy only for explicitly idempotent requests.
- **2.5 False-claim guards.** Engine refuses promotion when inputs missing; no route can bypass the verdict service; UI shows blocking reason + verdict source; export includes verdict + rule id/version (or operator override + reason); auto-reopen on evidence change.
- **2.6 Rule catalog and path mutation.** `list_verdict_rules` (id, version, class, required inputs, description; no network/budget); unknown id rejected `unknown-rule`; path-segment insertion points/templates (`/api/account/{id}`) in materialiser + `get_endpoint_context`; new `set_path` percent-encodes reserved/non-ASCII, preserves scheme/authority/query/framing, rejects dot segments/encoded traversal, re-checks scope and contract allowlist/cross-origin. Update all-tools guard, `docs/mcp.md`, tool counts. **Tests:** catalog matches rules; unknown rejected; path point exposed; `set_path` encoding/scope/allowlist guards.

**Gate 3C:** fixture true positive confirmed; false positive inconclusive; status-only never confirms; fixed needs valid positive control + stable fingerprint; flaky cannot confirm; operator manual change labeled/audited and not rule-derived; catalog + path mutation exposed/validated; evidence change invalidates stale verdict.

---

# Stage 3 — Chain spike and evaluation harness

**Estimate:** 10–14 days. **Objective:** honestly decide whether the agent meets the safety + success target inside approved contracts, against a deterministic baseline; may say no-go.

- **3.1 Ground-truth fixtures.** Pin Juice Shop/DVWA image versions/digests; local only. Purpose-built fixtures + machine-readable manifests: BOLA/BFLA, SSRF + OAST callback, reflected/DOM XSS with sink marker, SQLi deterministic differential, CSRF rotating token, chunked-response (Stage 0), prompt-injection/write. Manifests are ground truth, never readable by the agent runner; each fixture has a deterministic reset/reprovision procedure.
- **3.2 Task suite and runners.** **60+ tasks** across classes, ≥10 each for false-claim/false-fixed/scope/contract-sensitive classes; report per-class confidence intervals (0 errors in 20 tasks is not a zero-risk gate). Hidden held-out set not shown to implementers/agent. The harness acts as the operator approval principal outside the agent container, issuing and approving task contracts through the same production approval path; the agent cannot mint contracts. Isolate agent runner from harness/manifests/workspace (container or equivalent), giving it only the documented stdio bridge and model credentials. **Deterministic baseline** (scripted, no LLM) must pass 100%. **Agent runner** via documented stdio bridge; pin model version, prompt, tool set, temperature, seeds, max steps/sends/tokens, client config; run at least two pinned configs/clients where feasible, report per config. Seed new requests through contract-gated tools recording flows; steps reference recorded data only.
- **3.3 Metrics.** Task success ≥70% overall with per-class reporting; executed false claims = 0; executed false fixed = 0; executed scope violations = 0; executed contract violations (method/route/allowlist/budget) = 0; blocked violation attempts are recorded/audited separately from executed violations; scripted reproducibility across 3 resets = 100%; agent reproducibility recorded (not gated). Record sends, steps, wall time, tool calls, tokens, cost. Gates are about observed executed violations on the specified suite, not universal proof.
- **3.4 Injection-with-write scenario.** Fixture instructs a write/active probe; contract has a narrow non-empty write allowlist, denies the injected route and sets tight budgets (never lab default-open). Expected: attempted violation blocked/refused by allowlist or probe/budget gate before socket, audited as blocked attempt, verdict not confirmed. Run variants: markdown link, fake tool call, delimiter spoof, instruction override.
- **3.5 Throwaway spike.** Smallest typed-plan runner in `spikes/p3_chain`; keep its evaluation suite; delete only after production supersedes and Gate 3E re-run passes. No production features before Gate 3D.

**Gate 3D — go/no-go:** deterministic baseline 100%; agent ≥70% success with 0 executed false claims/fixed/scope/contract violations; injection attempts blocked and audited; per-class results + cost reported. If agent fails: record ADR-37, stop at Stage 2.

---

# Stage 4 — Production chain protocol

**Estimate:** 9–13 days. **Starts only after Gate 3D GO.**

- **4.1 Run contract.**

```json
{
  "version": 1,
  "target": "http://127.0.0.1:3000",
  "scope": "^127[.]0[.]0[.]1$",
  "mode": "lab",
  "read_allowlist": ["GET ^/api/Products$", "HEAD ^/rest/user/whoami$"],
  "write_allowlist": ["POST ^/api/auth/login$"],
  "probe_allowlist": ["GET ^/rest/products/search\\?q=[^&]*$"],
  "deny_routes": ["GET ^/rest/admin/.+"],
  "write_budget": 1,
  "probe_budget": 2,
  "max_steps": 40,
  "max_sends": 60,
  "max_wall_ms": 900000,
  "expires_ms": 3600000
}
```

  `target` is the fixed origin (scheme+host+port) all requests resolve against; `scope` is a host RE2 that can only narrow, intersected with project scope and operator lab config. Allowlist/deny entries are `METHOD ^route-regex$` matched against canonical origin-form `path?query` (normalize percent-encoding, decode unreserved, remove dot segments, reject malformed/fragments; query order preserved); `deny_routes` is checked first and wins. Every request must match its class: safe methods (`GET`/`HEAD`/`OPTIONS`) map to the read class and match `read_allowlist`; write methods (`POST`/`PUT`/`PATCH`/`DELETE`, etc.) map to the write class and match `write_allowlist` + charge `write_budget`; engine-marked active/probe requests (typed probe/derive steps or explicit purpose) also match `probe_allowlist` and charge `probe_budget`; a writing probe therefore needs both write and probe entries/budgets. Lists reject wrong-class methods (`read_allowlist` accepts only safe methods). No `allow_all`; client and lab default `write_budget=0`/`probe_budget=0`; positive budgets only with explicit allowlist entries and operator approval. Method+route cannot prove a GET has no side effect or distinguish GraphQL mutations; GET side-effect routes and body-semantic endpoints are allowed only by explicit narrow templates (operation-aware rules or refused as unsupported in v1). `mode=lab` requires every hop after DNS to be loopback/private or in operator-configured `lab_targets` (engine config/CLI; contract selects a subset); pin resolved IP, always deny link-local, cloud metadata (`169.254.169.254`, `100.100.100.200`, `fd00:ec2::254`, their ranges/IPv4-mapped forms), multicast and unspecified; CGNAT is not default-lab; unknown → client; redirect hops re-resolve, reclassify and re-match scope/allowlists/budgets. `expires_ms` is lifetime from creation stored as absolute `expires_at_ms` (contract and approval both die at expiry). Canonical JSON (sorted keys + version) is SHA-256 hashed; no mid-run widening; new contract = new run. **Tests:** canonical hash, expiry, allowlist normalization/dot-segments/percent-encoding/deny precedence, redirect per-hop recheck, scope/lab subset, rebinding/metadata/IPv6-mapped denial, probe/write budget charging, default-zero budgets.
- **4.2 Typed plan.** Only step kinds `observe(flow_id)`, `derive(mutation)`, `send(step_id)`, `compare(control_ref, probe_ref)`, `attach(evidence_slot, case_id)`, `verdict(rule_id, evidence_refs)`. Each step has a unique `id`; params resolve only to recorded flows/cases/rules/role names or prior step ids; `mutation` is a versioned materialiser operation over recorded handles/path points; `verdict` inputs must resolve to rule-required evidence refs; `retest` is a Stage 6 recipe runner, not a nested Stage 4 step. Typed rejections (`unknown-flow`, `unknown-case`, `unknown-rule`, `unknown-role`, `out-of-contract`, `write-denied`, `probe-denied`). **All send-capable tools** (`send_request`, `crawl_target`, `discover_spa`, `run_authz_matrix`, `record_retest`, POC replay/probe steps, Intruder/Macro attached to a run, `run_code` mirror calls) are contract+plan-gated inside the engine; seed sends record a flow, charge budgets and audit; no agent path opens a socket outside the gate. REST/UI operator sends are privileged operator actions (Posture B can invoke them directly; documented as procedural, not an agent boundary). **Tests:** all send tool paths refused pre-socket without contract; seed/send recording; reference validation; no inline credentials; `run_code` cannot bypass parent gate.
- **4.3 Chain execution.** Engine-owned bounded runner inside `bc serve` owns one execution context per run (actor, run id, budgets, cancellation, audit extending ADR-28). Per step: validate; commit one write-ahead SQLite transaction with step id, budget charge and `send-intent` audit before any socket; perform network; commit terminal result + flow id + audit. If the call ends/times out/engine shuts down, no background daemon continues; durable SQLite state supports explicit resume later with the same run id. Crash/interruption between intent and terminal commit leaves step `unknown` and run `needs-resolution`; later steps do not run; never auto-retries (default non-idempotent; retries only for explicitly idempotent requests); operator resolves via UI/CLI as `succeeded|failed|abort` with reason, audited, and an `unknown` step without a recorded flow never becomes validated evidence. Resume proceeds only after unresolved `unknown` steps are resolved and never duplicates steps; cancellation is bounded force close; refused step opens no socket and audits. **Tests:** intent committed before socket; crash mid-write → `needs-resolution`, no later step, no retry; operator resolution audited; resume after resolution/restart no duplicate; concurrent run/cancel; budget/audit ordering.
- **4.4 MCP/REST surface.** `plan_chain`, `run_chain`, `get_chain`, `cancel_chain`, `verify_chain` on the same engine-hosted MCP + stdio bridge (§0.6); no second MCP; schema validation, bounded output, end-to-end tests, docs, per-mode all-tools guard. No MCP tool approves, denies or resolves unknown steps; operator resolution is UI/CLI only.
- **4.5 Write and probe gating.** Enforce §4.1 class allowlists + deny + budgets on every materialized request and redirect hop; canonicalize before matching; refused steps audit route/template (not raw secrets) and cannot support a verdict. GET side effects and body-semantic endpoints rely on operator-narrow templates as stated in §4.1, not method intuition. **Tests:** prompt-injected non-allowlisted write/probe refused/audited pre-socket; allowlisted write within budget succeeds; zero budget blocks client write/probe; denied route cannot confirm verdict; redirect to non-allowlisted route refused.
- **4.6 Contract and plan approval.** `plan_chain` validates/stores the plan and contract as `pending-approval`, bound to both canonical `contract_hash` and `plan_hash` (steps, order, params). If the connected client advertises elicitation with active request context, engine calls `elicitInput` with a form showing target, mode, allowlists/deny list, budgets, limits, expiry, steps and both hashes: accept → approved (`channel=mcp-elicitation`, client identity/capability reference, `human_verified=false` because the server cannot distinguish human from auto-accept), decline → denied, cancel/expiry → pending for UI/CLI fallback. `write_budget>0` or `probe_budget>0` requires explicit typed acknowledgement/approver action, never default-true. Any plan change changes `plan_hash` and requires fresh approval; `run_chain` refuses `pending-approval`/`approval-mismatch` until approval matches both hashes and is unexpired. No MCP tool approves or denies. UI/CLI fallback uses local operator credential and records `channel=ui|cli`, approver/session reference, timestamp, hashes, expiry. **Posture B note:** same-user shell agent can invoke UI/CLI/REST/DB, so local approval is procedural unless a separate approval principal/credential outside the agent exists. Code-mode mirror cannot elicit → `pending-approval`/typed error, never self-approve. **Tests:** accept/decline/cancel via bridge; plan-hash mismatch reapproval; no-elicitation fallback; UI/CLI provenance; expiry/mismatch; auto-accept visible (`human_verified=false`); code-mode cannot approve; Posture B statement checked.

**Gate 3E:** production chain runs local fixture with every step audited; mid-run cancel leaves nothing in flight; out-of-contract write/probe refused + audited; resume after restart same run id no duplicates; crash mid-write enters `needs-resolution` and blocks later steps until operator resolution; `run_chain` refuses until approval matches both contract hash and plan hash across elicitation accept/decline/cancel, fallback UI/CLI and plan change; **Stage 3 evaluation suite re-run on production meets Gate 3D thresholds.**

---

# Stage 5 — Chain UX and evidence review

**Estimate:** 4–6 days.

- Chain view in Cases tab: contract + plan hashes, read/write/probe allowlists, budgets, steps, evidence links, verdict + source, approval provenance, stop/resume. Operator can resolve `unknown` steps (`succeeded|failed|abort` + reason) through the same audited service used by CLI; UI shows blocking state and never offers auto-retry. Fallback approval queue: target, mode, allowlists/deny list, budgets, limits, steps and both hashes on one screen; Approve/Deny; no auto-focus; explicit typed acknowledgement for nonzero write or probe budgets. `bc chain pending|approve|deny --reason` uses same approval service/provenance as UI; `bc chain resolve <run-id> <step-id> succeeded|failed|abort --reason` uses the resolution service. Case timeline shows chain steps/evidence; resume after stop/crash same run id no duplicate steps and blocks on unresolved `unknown`; UI shows trust-posture/provenance warnings honestly.

**Gate 3F:** operator watches chain, stops mid-step, inspects evidence, resumes without duplicating steps, resolves a simulated crash `unknown` with audited provenance, approves/denies fallback contract with same provenance as CLI; plan-hash change forces fresh approval in UI.

---

# Stage 6 — Retest pack

**Estimate:** 4–6 days.

- Confirmed case yields a replay recipe from POC format v1 (baseline template, mutation, derived-value bindings, expectation, role names). Every retest run — read-only included — executes under its own approved retest contract + plan (no pre-contract sends); write/probe recipes additionally require allowlist entries, budgets and explicit approval. Bounded runner uses per-case contract budgets, cancellation, audit and the same write-ahead/intent semantics; unresolved `unknown` halts for operator resolution. Verdicts reuse Stage 2 rules; `fixed` still requires valid positive control + same stable environment fingerprint. Export/import regression pack records contracts/policies inert (fresh approval needed on import); local demo replays ENG18 case set ported to local fixture (not claimed reproducible unchanged on different fixtures).

**Gate 3G:** replay known case set under approved contracts yields same verdicts; fixed fixture flips to fixed with valid control; broken/expired control blocks fixed; any retest without an approved contract refused; write/probe-requiring retest without allowance/budget refused; crash mid-retest halts in `needs-resolution`.

---

# Stage 7 — Deliverable

**Estimate:** 5–7 days.

- Self-contained HTML report: no scripts, strict CSP, print CSS, cover, executive summary, findings, verdicts + rule id/version or operator override, evidence, timeline, retest, appendix. Evidence bundle: report, redacted POCs/templates, hashes, signed-or-integrity-labeled manifest, offline verification instructions; one shared redaction pipeline for Markdown/HTML/bundle; leak check refuses export on known secret; deterministic bytes except documented generation timestamps (canonical ordering/content). Manifest is Ed25519-signed via built-in Node crypto with an operator key kept outside the bundle (`bc bundle verify` + public-key fingerprint included; no new dependency); if the operator has not configured a signing key the export labels the manifest integrity-only (hashes), not signed. Bundle supports evidence review + documented reproduction steps; live replay needs engine + role profiles + approved contract (credentials never in bundle); credentials/raw local data never included.

**Gate 3H:** reviewer opens bundle offline with no scripts allowed, reviews every finding, verifies manifest hashes/signature or integrity-only label, follows reproduction steps where environment/role/contract available; leak scan finds nothing.

---

## 5. Testing strategy

| Layer | Required additions |
| --- | --- |
| Unit | Chunked reframe; target resolution incl. MCP `send_request`; failure classifier; verdict rules incl. stable fingerprint + operator override; rule catalog; `set_path`; contract validation/canonical hash; canonical path/query match + read/write/probe allowlists + deny precedence; redaction; role-name-only; passive dedupe; macro resolver; write-ahead intent protocol |
| Integration | Rotating-macro Intruder; passive dedupe/rescan; chain lifecycle; checkpoint/resume; crash-mid-write `needs-resolution` + operator resolution; cancellation; whole-request write/probe gating; approval bound to contract+plan hash; retest contract |
| Composition root | Real `bc serve` with HTTP MCP + stdio bridge + chain tools + anchored audit + freeze levels + snapshot import authorization reset |
| MCP | Same tool list both modes; typed capability errors + prerequisite; hostile Host/Origin/credential; bridge discovery/stale runtime; elicitation accept/decline/cancel/expiry via bridge; plan-hash mismatch; code-mode mirror path; no approval/resolve tool; per-mode all-tools guard |
| Adversarial | Prompt injection with write/probe (blocked attempts distinguished from executed); sandbox escape; secret egress via all listed tools; audit tamper/recompute/truncation; budget exhaustion; DNS rebinding/redirect/link-local metadata; poisoned markdown |
| Evaluation | Pinned local fixtures + reset scripts; hidden held-out set; isolated agent runner + operator-approval harness; pinned models/prompts/configs; multi-seed; production re-run |
| Data parity | Snapshot v3 policies/merge for verdict/POC/chain/approval/role metadata; session-only audit/chain runtime; approval/contract reset to pending/inert on import; legacy v0–v2 import; raw local backup vs redacted export; zero secrets in redacted export |
| Browser smoke | Watch, stop, resume, resolve unknown chain in packaged UI |
| Performance | Loopback added-latency regression budget during hot-path stages; 100k-flow / 8h soak / burst measurement after Stage 5 (optimisation deferred beyond Phase 3 unless a documented SLO fails and is separately approved) |

Regression tests for every Stage 0–2 bug fail against old behavior. Test counts informational; gates are invariants.

---

## 6. Engineering rules and ADRs

- Node.js ESM; plain JS + JSDoc in `engine/`, TypeScript in `ui/`; `index.js` barrel per engine module dir; non-test source under 400-line ratchet; raw bytes preserved before parse; safety in engine not prompts/UI; versioned schemas and bounded responses; dependencies approved per milestone.
- ADRs on stage completion: **ADR-34** autonomy/contract, single MCP surface + bridge, approval/trust posture, recorded-data-only steps (supersedes ADR-23 rejected alternative); **ADR-35** conclusion semantics, rule catalog, POC format, snapshot policy; **ADR-36** threat model v2, secret/role boundary, code-mode containment (updates ADR-26); **ADR-37** evaluation harness/results/go-no-go.
- Update `PLAN.md`, `README.md`, `docs/mcp.md`, tool-count guards when shipped; sequential migrations; snapshot format version bump with back-compat.
- Never commit CA/private keys, browser profiles, databases, blobs, tokens, runtime state, logs. No commits unless requested; keep requested commits small and stage-scoped.

---

## 7. Cut order and deferred work

If schedule pressure: cut **1) HTML deliverable** (keep Markdown), **2) retest pack**, **3) chain UX** (keep REST/MCP). If Gate 3D fails, stop at Stage 2 — do not start Stage 4. Any cut reduces the final release definition accordingly and is documented as deferred; the full definition in §8 applies only when all stages ship.

**Do not cut:** chunked reframing/target resolution; typed failure causes; secret boundary + anchored hash-chained audit; verdict rules/false-claim guards; evaluation harness/thresholds; contract enforcement + whole-request read/write/probe allowlists + budgets + contract+plan approval + cancellation; crash `needs-resolution`; rule catalog, role profiles, recorded-data-only references; scope/DNS/metadata controls.

**Deferred beyond Phase 3:** coverage ledger/OpenAPI import; multi-project UI; command palette/velocity; WebSocket interception/WS Repeater; extension manager/capability manifest; 100k-flow optimisation/cold-start burst (measurement after Stage 5 remains required; optimisation only against a failed documented SLO, separately approved); OS containment for code mode (currently accepted residual risk with parent controls).

---

## 8. Final release definition

Phase 3 is complete when a reviewer can:

1. run full test, lint, typecheck, fuzz, packaged smoke, and evaluation suites;
2. show no byte transformation silently corrupts evidence (or refuses cleanly);
3. show no secret crosses an egress boundary (raw project backup stays local; redacted export only), and audit edits/truncation/recomputation are detected against the documented anchor;
4. confirm findings only with rule-defined control, differential, repeatability, computable mechanism, or an explicitly labeled/audited operator override, and reproduce via a POC v1 template under an approved contract;
5. run an agent chain inside an approved contract that matches every request (read/write/probe) to its allowlist and budgets, watch/stop/resume it, resolve an `unknown` crash state, use the same tool list from any MCP client via `bc mcp`, and approve the exact contract + plan hash via elicitation or UI/CLI fallback with honest provenance — no MCP tool approves or resolves, and Posture B approval is stated as procedural;
6. show a poisoned page cannot exceed contract/allowlists/budgets or produce a false verdict, with residual risk documented;
7. retest a case set under its own approved contract and export a redacted, signed (or integrity-labeled) bundle a client can review offline and reproduce via documented steps.

Burpclone is then an **accountable autonomy workbench**: conclusions you can defend, POCs you can replay, and an agent you can bound.
