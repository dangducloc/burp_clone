# Burpclone Phase 4 — Extensible surface (4.1: extension registry)

**Date:** 2026-12-27 · **Status:** ✅ **Phase 4.1 COMPLETE** — Stages 4.1.0–4.1.5 shipped (**Gate 4A PASS 2026-12-28, Gate 4B PASS 2026-12-28** — 828/828 tests across 84 files, lint/typecheck/secret-scan clean, `docs/demos/extensions-verify.mjs` 11/11 over the real HTTP-MCP topology, ADR-40/41 written). burpclone has an operator-gated extension registry: the operator installs signed bundles, the agent reads capabilities and runs read-class helpers inside the sandbox, and no MCP path mutates the registry.
**Supersedes:** nothing; `PLAN.md`, `PLAN.phase2.md`, `PLAN.phase3.md` remain the delivery history
**Direction:** make the last backlog item — the extension manager — real, the only way this codebase allows: a registry the operator controls, discovery the agent can read, and execution that is bounded, audited, and never self-installed.

**Rev 2 decision (2026-12-28, at implementation):** Phase 4.1 invokes **read-class extensions only**. The original I-38 wording assumed a direct contract-bound invocation; the codebase reality is that the contract gate lives in the chain runner (ADR-38) and direct tools are scope+freeze+budget gated without contracts. Duplicating a second gated send path inside the extension mediator would create exactly the parallel send authority ADR-7 forbids, so write/probe-class manifests refuse invocation with a typed error naming the planned contract-gated chain step — no extension invocation exists outside a contract because no such invocation exists. When the chain integration lands, the mediator's method inspection is replaced by `gateRequest` against the run's contract ([ADR-41](./docs/adr/adr-041-extension-runtime-containment.md)).

**Decision record (2026-12-27 review):** the extension manager was deferred twice for the right reason — no plugin surface before the capability model is stable (PLAN.phase2 non-goals; PLAN.phase3 "deferred beyond Phase 3" with capability manifest). Those preconditions now exist: per-run API auth (ADR-27), shared execution context (ADR-28), the contract gate (ADR-38), code-mode budgets (ADR-26), the kill switch, and the hash-chained audit. The chosen shape is **MCP-native**:

1. **Discovery is agent-readable:** `list_extensions` + `get_extension_manifest` are read-only MCP tools, the same pattern as `list_verdict_rules` and `list_role_profiles`.
2. **Mutation is operator-only, forever:** install/enable/disable/remove happen through `bc extension …` CLI and operator-credential REST. There is **no MCP tool that installs, enables, disables, or removes** an extension. An agent that can install code has won — page-controlled prompt injection must never reach "run arbitrary code on the tester's machine".
3. **Execution is an operator-gated capability call:** `invoke_extension` runs an extension as a short-lived child process (the code-mode containment posture, ADR-26/30: residual risk + parent controls, honestly documented as not an OS sandbox). The manifest is the authority; the parent owns the sender, budgets, and audit.
4. **Extensions produce evidence, never verdicts:** deterministic verdict rules stay engine-defined (`verdict_source` is never `extension`). This keeps the Phase 3 conclusion model intact.

---

## 1. Baseline and current state

- **788/788 tests across 80 files** pass (2026-12-27, commit `d4109bd`); Biome lint, `tsc --noEmit`, and the secret scan are clean.
- Migrations through **029** (`chain_runs`); newest ADR is **ADR-39**; MCP exposes **41 tools** with the same list in every launch mode (ADR-34, I-31).
- Phase 3 shipped: contract-gated agent chain with operator approval, verdict rules (`response-differential@1`, `oast-interaction@1`, `dom-sink@1`), POC v1, retest pack, signed offline deliverable (`engine/report/bundle.js`, Ed25519).
- Reusable pieces this phase builds on — no new dependency:
  - `engine/api/code_mode/` (`register.js`, `runtime.js`, `facade_doc.js`): child-process budget runtime + `bc.<tool>(args)` facade + tool-call budgeting.
  - `engine/chain/contract.js`: the contract gate that binds every agent send-capable tool (I-17).
  - `engine/report/bundle.js`: Ed25519 signature envelope over a canonical file set — reused for signed extension bundles.
  - `engine/api/routes/` freeze posture (operator credential + Host/Origin checks, migration 025): the template for operator-only mutation routes.
  - Kill switch (`bc control freeze|thaw`, migration 025) and audit chain (migration 026).

| Gap | Evidence | Consequence |
| --- | --- | --- |
| No plugin surface at all | Backlog item deferred since Phase 2 §non-goals | Every new check must be an engine commit |
| Extension data is producer-only | `list_dom_sinks`/`list_browser_events` read operator-browser output; agent's own browser sessions carry no extension (discovery Chromium launches without `--load-extension`) | Agent consumes evidence but cannot request new observations |
| `run_code` exists but is unscoped | One script = full `bc.*` facade (budgeted, but not capability-narrowed) | No way to hand a narrow, reviewable capability to a helper |

---

## 2. Goals and non-goals

**Goals:** (1) a durable, tamper-checked extension registry in the project database; (2) signed bundle install with operator-held key verification; (3) versioned capability manifest (`extension-manifest@1`) that is the sole authority at runtime; (4) MCP discovery tools with the same tool list in every transport; (5) `invoke_extension` bounded by wall clock, tool-call/send/output budgets, scope, contract, kill switch, and audit; (6) extension results attach as case evidence with source provenance; (7) honest documentation of the containment model (residual risk + parent controls, ADR-26 posture).

**Non-goals:** no agent-initiated install/enable/disable/remove — no MCP registry mutation tool, ever; no MV3/browser-side extension loading or management (the bridge extension stays operator-shipped per ADR-18); no Burp `.jar`/`.py` extension compatibility (already out of scope, PLAN.md §out-of-scope); no marketplace, network install, auto-update, or "install from URL the agent saw"; no daemon — extensions are short-lived child processes that die with their invocation; no claim that `node:vm` or Node permissions make the runtime an OS boundary; no extension-written verdicts or verdict overrides; no new dependency without a milestone proposal.

---

## 3. Invariants (testable, numbering continues from Phase 3)

| ID | Invariant |
| --- | --- |
| I-35 | Registry mutation happens only through operator-authenticated local CLI/REST; no MCP tool installs, enables, disables, or removes an extension; every mutation is an audit-chain entry. A `network` or `global` freeze refuses every extension invocation. |
| I-36 | An extension runs only as a short-lived child process owning no database, browser, secret, or engine state; all its tool calls pass the parent-owned sender/budget/audit; wall-clock expiry kills the child and waits for terminal flow state; nothing survives the invocation. |
| I-37 | The signed manifest is the runtime authority: tool calls outside the manifest's declared tools are refused before any socket opens; manifest budgets can only lower parent caps; install verifies the Ed25519 signature and records the bundle hash, and `enable` re-verifies it (tamper refuses enable). Unsigned installs exist only behind an explicit dev flag, are stored flagged, and are audited. |
| I-38 | Agent-actor `invoke_extension` is send-capable and therefore contract-bound (I-17): no invocation outside an approved, unexpired contract; every network request the extension causes (including redirect hops) charges send + read/write/probe budget (I-18/I-20); refusal opens no socket and audits. Operator/CLI invocation needs no contract but charges its own execution context. |
| I-39 | Extension output is evidence only: it may attach to cases and be referenced by steps, but never produces or promotes a verdict; outputs cross no egress boundary unredacted (I-21); the snapshot export excludes the extension registry, and imported evidence from another machine degrades to its redacted summary. |

---

## 4. Delivery order, estimates, gates

```text
4.1.0 Registry + manifest + signing → 4A | 4.1.1 Operator CLI/REST → 4A
4.1.2 MCP discovery tools → 4A        | 4.1.3 Runtime + invoke → 4B
4.1.4 Docs + coverage + demo → 4B     | 4.1.5 Evidence + snapshots → 4B
```

**Estimates (implementation days):** 4.1.0: 3–4 · 4.1.1: 2–3 · 4.1.2: 1–2 · 4.1.3: 5–7 · 4.1.4: 1–2 · 4.1.5: 2–3 = **14–21 days** (~3–4 full-time weeks; ~7–14 weeks at 2–3 part-time days/week before buffer/rework).

Gate 4A is a standalone exit ramp: registry + operator-only install + discovery alone ship value (reviewable capability inventory), even if the runtime slips.

**ADR order (per repo convention — written when the implementing milestone completes):** ADR-040 (extension registry, manifest, operator-only mutation posture) at Gate 4A; ADR-041 (extension runtime containment + contract binding, honestly restating the ADR-26 residual-risk posture) at Gate 4B.

---

# Stage 4.1.0 — Registry, manifest, signed bundles

**Estimate:** 3–4 days. **Objective:** a tamper-checked registry whose contents are exactly what the operator installed.

- **Migration `030_extension.sql`:** `extension` table — `id`, `name`, `version`, `manifest_json`, `manifest_hash`, `bundle_dir`, `bundle_hash`, `signature_status` (`verified`|`unsigned-dev`), `enabled`, `installed_at`, `installed_by`, `note`. New module `engine/extension/` with the mandatory `index.js` barrel.
- **Manifest schema `extension-manifest@1`** (zod, strict): `id`, `name`, `version`, `entry` (one script file), `capabilities.tools` (explicit list of MCP tool names the facade exposes), `capabilities.network_class` (`read`|`write`|`probe`), `budgets` (`wall_clock_ms`, `max_tool_calls`, `max_sends`, `max_output_bytes`). Unknown fields rejected; budgets validated against parent caps at spawn, never widened.
- **Bundle format + signing:** manifest + code files + `signature.json`, reusing the `engine/report/bundle.js` Ed25519 envelope (alg, key id, signature over the canonical manifest + per-file hashes). Install requires `BC_EXTENSION_PUBKEY_PATH`; `bc extension install --allow-unsigned` is the only unsigned path, stores `signature_status=unsigned-dev`, and writes a loud audit entry.
- **Tamper check:** `enable` recomputes the bundle hash and refuses on mismatch (and audits the refusal).

**Tests:** schema strictness; signature verify pass/fail; tampered file refuses install; hash mismatch refuses enable; unsigned-dev flag stored + audited; manifest budgets validated.

---

# Stage 4.1.1 — Operator CLI + REST (mutation surface)

**Estimate:** 2–3 days. **Objective:** the only doors into the registry are operator doors.

- **CLI:** `bc extension list|install <bundle>|enable <id>|disable <id>|remove <id>`.
- **REST (operator credential, freeze posture — ADR-27 auth + Host/Origin checks):** `GET /v1/extensions`, `POST /v1/extensions/install`, `POST /v1/extensions/:id/enable`, `POST /v1/extensions/:id/disable`, `DELETE /v1/extensions/:id`. Non-operator credentials get 403.
- **No network fetch during install:** the bundle path is local; there is no downloader in this feature at all.
- Every mutation (including refusals) is an audit-chain entry (I-35).

**Tests:** REST auth matrix (operator vs regular vs none); audit entries for install/enable/disable/remove/refusals; no outbound connection during install (assert via existing network-budget counters); freeze state untouched by registry operations.

---

# Stage 4.1.2 — MCP discovery tools

**Estimate:** 1–2 days. **Objective:** the agent can read what exists, in every launch mode.

- **Tools:** `list_extensions` (id, name, version, enabled, capability summary — no code, no paths), `get_extension_manifest` (full manifest + hash + signature status).
- **Transport parity (I-31):** same tool list in `bc serve`-hosted MCP and standalone `bc mcp`. Standalone mode serves these reads from the project DB (the registry is local state) and returns typed `capability-unavailable` (`run bc serve`) for `invoke_extension` — the established pattern.
- Docs and the all-tools coverage guard updated (see 4.1.4).

**Tests:** tool×mode matrix entries; standalone typed error for invoke; mcp.md updated + guard passes; read tools never expose bundle paths or code.

---

# Stage 4.1.3 — Runtime + `invoke_extension`

**Estimate:** 5–7 days. **Objective:** bounded execution where the manifest, not the caller, decides what is possible.

- **Child process:** spawn per invocation from `engine/api/code_mode/runtime.js` patterns — clean env, Node permission flags, no FSM, no secrets, no DB, no browser handles; wall-clock kill (I-36); cancel kills the child and waits bounded time for terminal flow state (I-23); crash returns a typed error, never auto-retries.
- **Manifest-filtered facade:** the child gets a `bc.<tool>(args)` facade limited to `capabilities.tools`; anything else is a typed refusal before dispatch. Facade calls reuse the guarded shared tools — scope gate, contract gate, budget, audit are inherited, not reimplemented.
- **`invoke_extension` MCP tool** (input: `extension_id`, `arguments` object, optional `case_id`, optional wall-clock override that can only lower): fail-closed when the engine is absent (typed capability error), when the extension is disabled, when frozen (`network` or `global`), and — for agent actor — when no approved contract covers it (I-38); the network class charges read/write/probe budgets (I-20).
- **Audit:** one entry per invocation (extension id@version, bundle hash, actor, contract ref when present, budget charged, outcome) plus the inherited per-send entries.

**Tests:** tool refusal outside manifest; budget exhaustion (wall clock, tool calls, sends, output) each cutting the child; freeze blocks invocation; agent actor without contract refused; scope block opens no socket; cancel waits for terminal state; crash mid-run audited and unretried; output redaction (I-21); snapshot of the audit shape.

---

# Stage 4.1.4 — Docs, coverage, demo

**Estimate:** 1–2 days. **Objective:** the feature is documented the way this repo documents: honestly.

- **`docs/extensions.md`:** bundle format, signing, operator lifecycle, the manifest contract, the threat model (prompt-injection rationale for operator-only install; residual-risk containment statement per ADR-26 style — what the parent controls, what it does not).
- **`docs/mcp.md`:** the three new tools; README tool count 41 → 44.
- **All-tools coverage guard:** every new tool has a test and a doc entry (the guard fails otherwise); `docs/demos/extensions-verify.mjs` walks install → discover → invoke → freeze → refused invoke → evidence attach.

**Tests:** guard updates; demo script green against a real engine.

---

# Stage 4.1.5 — Evidence integration + snapshot rule

**Estimate:** 2–3 days. **Objective:** extension output lands where conclusions live — as evidence, never as verdicts.

- **Case evidence:** `attach_evidence` accepts extension results (source class `extension:<id>@<version>`, redacted summary + output blob ref); the case timeline shows them like any other evidence class.
- **Verdict isolation:** verdict rules and overrides stay engine-defined; nothing in the extension path can write `verdict` or `verdict_source` (I-39; asserted by a test that fails if the table gains such a write path).
- **Snapshot rule:** export excludes the extension registry (machine-local, like browser profiles/CA); import of evidence originating from an extension on another machine degrades to its redacted summary (I-39, ADR-31 spirit).

**Tests:** attach/link/list timeline; extension result never mutates verdict columns; snapshot export/import behavior; redaction of attached output.

---

**Gate 4A — ✅ PASS 2026-12-28.** Stages 4.1.0–4.1.2 shipped on `feature/phase-4` (commits `f27d882`, `d9cbf93`, `46e0851`). Evidence: migration 030 (`extension`), `engine/extension/` (manifest strict schema, Ed25519 bundle signing reusing the report envelope, registry with enable-time tamper re-verification, managed-copy integrity), operator CLI + REST with audit entries and typed refusal codes, MCP `list_extensions` + `get_extension_manifest` with transport parity. Tests: `tests/extension-registry.test.js` (19), `tests/extension-api.test.js` (7), the MCP tool-set guards; live CLI smoke found and fixed the bodyless-POST content-type bug. The registry is provably operator-only: no MCP mutation tool exists (guard asserts the exact list), mutations and refusals are audited. ADR-40 written.

**Gate 4B — ✅ PASS 2026-12-28.** Stages 4.1.3–4.1.5 shipped (commits `74e203c`, `a8c58e8`). Evidence: `invoke_extension` over the code-mode sandbox child with the manifest-filtered facade (undeclared tools refused pre-dispatch; read-class method inspection refuses non-safe methods before any socket), budgets (wall clock/tool calls/sends/output) each cutting the run, freeze + disabled + unknown refusals before spawning a child, typed `extension-network-class-unavailable` for write/probe manifests (Rev 2), egress redaction, `mcp-invoke-extension` audit entries; migration 031 (`extension_run`) + the `extension_run` evidence kind + snapshot merge with id remap while the registry stays machine-local; verdict isolation asserted end to end. Tests: `tests/extension-invoke.test.js` (9), `tests/extension-evidence.test.js` (3), full suite 828/828 across 84 files; `docs/demos/extensions-verify.mjs` 11/11 PASS. ADR-41 written; `docs/extensions.md` records the honest residual-risk posture.

---

## 5. Risks

| Risk | Mitigation |
| --- | --- |
| `code_mode/runtime.js` coupling: budget runtime is shaped for `run_code` scripts | Extract a shared child-process supervisor only if the seam is clean; `run_code` behavior is pinned by existing tests and must not move |
| Manifest tool-list vs facade docs drift | `get_extension_manifest` renders from the same schema the facade filter consumes; the coverage guard compares both |
| Part-time schedule slip | Gates are split so 4A ships a complete, safe feature (registry + discovery) on its own |
| Scope creep toward "marketplace" | Non-goals are explicit: no downloader, no network install, no auto-update; install is a local file path, forever |

## 6. Menu beyond 4.1 (not scoped here)

- **Themes:** per the Phase 2 wrap-up note, the UI already has light/dark switching — only a documentation correction remains; likely closed as "done, record it" rather than built.
- Signed extension-bundle sharing between operators (out-of-band file exchange, still no network install).
- Extension-contributed *verdict proposals* (engine-reviewed, still never auto-applied) — only if a real engagement shows evidence-only output is too weak.
- Phase 3 wrap-up items stay out of scope with their recorded trigger conditions (PLAN.phase3.md).
