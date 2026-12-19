# Burpclone Phase 2 — Trustworthy Investigation Workbench

**Date:** 2026-12-14  
**Status:** Stages 0–3 complete (Gates A–D PASS); Stage 4 complete as optional follow-up
**Supersedes:** no historical document; `PLAN.md` remains the delivery history  
**Product direction:** finish the safety and correctness contract first, then
differentiate burpclone through evidence, retest, and hand-off workflows

---

## 1. Baseline and honest current state

The original M0–M12 roadmap and the major post-MVP features are implemented.
The current working tree has HTTP/1.1 and HTTP/2 MITM, WebSocket history,
Repeater, Intruder, Macros, Comparer, OAST, an isolated Chromium/CDP session,
project snapshots, and a 34-tool MCP server with code mode.

Verification performed before writing this plan:

- **514/514 tests pass across 45 files**.
- Biome lint passes.
- `tsc --noEmit` passes.
- The raw-byte parser, shared scope gate, HTTP/2 fidelity label, safe response
  rendering, and MCP mirror architecture are strong foundations worth keeping.

The product is therefore **feature-complete beta**, not production-hardened.
The principal remaining risks are not missing Burp features. They are places
where a documented invariant works in one module but not in every production
path: duplicate macro execution, credential forwarding across redirect origins,
optional hook/audit wiring, incomplete snapshot merge, unbounded I/O, and tests
that exercise modules without exercising their composition root.

### Guiding rule

> **No new product surface ships before the safety, protocol, and data-integrity
> gates below pass.**

Documentation, regression tests, and ADR work may proceed in parallel. Case
Files implementation starts only after Gate C.

---

## 2. Phase 2 goals and non-goals

### Goals

1. One operator action causes exactly the intended side effects, once.
2. Credentials never cross an origin boundary implicitly.
3. Every tool-initiated network request is scoped, budgeted, recorded, audited,
   and cancellable through one execution path.
4. Protocol handling is bounded and correct for real HTTP response semantics.
5. Project import/export does not silently discard supporting evidence.
6. MCP tools return bounded, explicit contracts rather than accidental dumps.
7. History remains responsive under the documented traffic budget.
8. Burpclone gains a distinctive investigation workflow: **Case Files /
   Evidence Graph**, linking baseline, probes, proof, retest, and report.

### Non-goals for this phase

- No return of the removed built-in Chat, active scanner, or autonomous agent.
- No unattended exploitation or production-target automation.
- No extension manager before API authentication and capability boundaries are
  established.
- No single-binary SEA retry, HTTP/3 work, mobile certificate-pinning bypass,
  or Chromium fork.
- No `worker_threads` optimization without a measured hotspot.
- No HTML/PDF report generator in the first Case Files slice; deterministic
  Markdown comes first.
- No new dependency without a milestone-specific proposal and approval.

---

## 3. Invariants that must become testable

| ID | Invariant |
| --- | --- |
| I-1 | One Repeater Send executes each selected macro exactly once. |
| I-2 | Redirects never forward credential headers to a different origin. |
| I-3 | Loopback binding alone is not an API trust boundary; REST and WS require valid host, origin, and run credentials. |
| I-4 | `max_sends = 0` means no tool-initiated network request, including crawling. |
| I-5 | Every actual request consumes budget and produces a terminal flow plus an audit record; refused out-of-scope sends open no socket. |
| I-6 | Timeout or cancellation aborts in-flight work and waits for terminal cleanup; killing only the code-mode child is insufficient. |
| I-7 | Proxy and Repeater share response semantics for HEAD, 1xx, 204, 304, and valid chunk extensions. |
| I-8 | Every response and decompression path has a byte limit and a connect-to-completion deadline. |
| I-9 | The engine is the only scope authority; UI badges and send decisions do not reimplement scope matching. |
| I-10 | Snapshot merge preserves every table declared mergeable and documents every intentional exclusion. |
| I-11 | List/search MCP tools return metadata only, with explicit output-byte limits. |
| I-12 | Production composition roots, not only isolated modules, prove hooks, scope, audit, and cancellation behavior. |
| I-13 | Raw wire bytes remain immutable; decoded bodies are shared views used by every consumer. |
| I-14 | Performance claims come from reproducible measurements, not from test counts. |

---

## 4. Delivery order and gates

```text
Stage 0: Safety and side effects
       ↓ Gate A
Stage 1: Protocol and production wiring
       ↓ Gate B
Stage 2: Data integrity and measured performance
       ↓ Gate C
Stage 3: Case Files / Evidence Graph
       ↓ Gate D
Stage 4: Advanced discovery and authorization workflows
```

Estimates are implementation-day ranges, not calendar commitments. At the
project's historical part-time pace, Stages 0–3 are approximately 4–7 weeks.

---

# Stage 0 — Safety and side effects

**Estimate:** 4–6 implementation days  
**Objective:** remove actions that duplicate side effects, leak credentials, or
escape the intended network authority.

## 0.1 Execute macros exactly once per Repeater Send

**Evidence:** `ui/src/tabs/RepeaterTab.tsx` resolves selected macros and then
passes the same IDs to `/v1/repeater/send`; `engine/api/routes/repeater.js`
resolves them again. Macro resolution itself sends requests.

### Implementation

- Choose one owner for macro resolution: the REST send route.
- The UI submits the original request plus selected macro IDs.
- The engine resolves once, sends once, and returns enough information for the
  UI to display the exact resolved request without resolving again.
- Preserve Content-Length reframing and the existing shared sender path.
- Keep unresolved-token behavior explicit: no final request is sent when a
  required token is missing.

### Required tests

- One Repeater Send with one macro creates exactly one macro flow and one final
  flow.
- Multiple selected macros execute once each, in the configured order.
- A changing CSRF token is resolved from the same execution used by the final
  request.
- Missing token produces zero final-origin hits.
- A UI-to-REST integration test covers the actual sequence, not only the two
  endpoints separately.

## 0.2 Strip credentials on cross-origin redirects

**Evidence:** `engine/pipeline/redirect.js` preserves nearly every original
header while `engine/pipeline/sender.js` rechecks only destination scope.

### Implementation

- Compare normalized `(scheme, host, port)` between adjacent hops.
- On origin change, remove at least `Authorization`, `Proxy-Authorization`,
  and origin-bound cookie material before constructing the next request.
- Keep same-origin redirect bytes as unchanged as possible.
- Cookie-jar behavior remains RFC 6265 domain/path/Secure matching; it is not a
  substitute for stripping `Authorization`.
- Document treatment of other authentication-bearing headers rather than
  silently guessing; custom credential headers remain the caller's explicit
  responsibility.

### Required tests

- Two different in-scope hosts: second origin receives no source credentials.
- HTTPS-to-HTTP and HTTP-to-HTTPS origin changes are covered.
- Same-origin redirect preserves authorization.
- Cookie jar enabled and disabled are both covered.
- Out-of-scope redirect still opens no socket and is audited.

## 0.3 Establish a real local API trust boundary

**Evidence:** the API binds `127.0.0.1`, but REST and `/v1/events` lack Host,
Origin, and run-credential enforcement.

### Implementation

- Generate a high-entropy per-run credential; never derive it from predictable
  process data.
- Require authentication for REST, WebSocket events, render/body routes, and
  mutating endpoints.
- Validate Host against the actual local listener.
- Validate Origin for browser REST requests and WebSocket handshakes.
- Provision the packaged UI, Vite development UI, and MV3 extension without a
  public unauthenticated bootstrap endpoint and without query-string tokens.
- Do not write the credential to project snapshots, audit params, application
  logs, reports, or committed extension configuration.
- Record the final provisioning model in an ADR when the milestone completes.

### Required tests

- Invalid Host and attacker Origin are rejected for REST and WS.
- A cross-origin simple POST cannot launch the browser or mutate state.
- Valid packaged UI, Vite, and extension clients continue to work.
- Missing/invalid credentials fail closed; static error responses do not leak
  project data.
- Existing REST/WS contract tests run with valid test credentials.

## 0.4 Introduce a shared execution context for network authority

**Evidence:** code mode counts only calls named `send_request`, while
`crawl_target` emits requests outside that counter. `send_request` writes an
MCP audit entry but crawl does not write equivalent per-request entries.

### Implementation

Create an internal execution context carried through REST/MCP/mirror handlers
and the shared sender. It should contain, as applicable:

- actor and source;
- run/tool-call identifier;
- network-request budget;
- cancellation signal;
- hook registry and audit context.

The context is engine-owned; script arguments cannot supply or alter it.

Move actual request accounting to the shared sender so it covers Repeater,
Intruder, Macros, crawl, MCP, code mode, and redirect hops. Keep tool-level
summary audit entries where useful, but do not rely on wrappers for basic
request accounting.

For code mode:

- `max_sends = 0` disables every network-emitting facade call.
- Track in-flight tool calls in the parent.
- Timeout/abort cancels their signals, waits for flows to reach terminal state,
  then finishes the run and removes the child.
- Output statistics report actual network requests, refused calls, and cut
  reason honestly.

For crawl:

- Bound attempts by `successful + failed`, not successful pages alone.
- Enforce the execution-context request budget per actual GET.
- Preserve same-origin and scope checks.

### Required tests

- `run_code({ max_sends: 0 })` cannot send directly or through crawl.
- `crawl_target({ max_pages: 1 })` performs at most one attempt even when the
  page contains many dead links.
- A slow origin plus a short code-mode timeout produces no later request after
  the run returns.
- Every successful origin hit has one terminal flow and one request audit entry
  with a run identifier.
- Out-of-scope refusal opens no socket and does not consume network budget.
- Redirect hops consume their own request budget and are audited individually.

## Gate A — Safety **PASS (2026-12-15)**

All Stage 0 regression tests, the full suite (**509 tests across 45 files**),
lint, and typecheck pass. `docs/demos/stage0-verify.mjs` passes all 12 checks
against **local origins only**, proving:

1. one macro execution per Repeater Send;
2. no credentials at a second in-scope redirect origin;
3. rejected hostile REST/WS origins;
4. zero network requests from read-only code mode, including crawl;
5. no in-flight side effects after code-mode cancellation.

Design records: [ADR-27](./docs/adr/adr-027-local-api-trust-boundary.md) and
[ADR-28](./docs/adr/adr-028-shared-network-execution-context.md). The portable
bundle also passes `pnpm package --skip-build --no-zip`, including authenticated
API/UI, RE2, SQLite, and sitemap verification.

---

# Stage 1 — Protocol and production wiring

**Estimate:** 5–8 implementation days  
**Objective:** make the declared engine behavior true for every execution path,
with bounded resource use.

## 1.1 Unify HTTP response completion and I/O bounds

### Implementation

- Build one response-completion helper with request/status context and use it
  in proxy and Repeater paths.
- Handle HEAD, interim 1xx responses, 204, and 304 correctly.
- Accept valid chunk extensions in the same scanner used for completion.
- Preserve the raw-byte contract; completion logic must not normalize stored
  bytes.
- Apply a connect-to-completion deadline covering DNS/TCP/TLS and response read.
- Replace repeated whole-response concatenation with bounded accumulation or a
  streaming strategy.
- Define explicit oversize behavior: abort with a terminal error or store a
  marked truncation; never silently label an incomplete response complete.
- Use bounded decompression everywhere, including Decoder gzip and WebSocket
  permessage-deflate.

### Required tests

- HEAD with nonzero Content-Length completes without waiting for a body.
- 204/304 keep-alive responses complete without connection close.
- `100 Continue → 200` works in proxy and Repeater.
- Valid chunk extensions work; malformed framing still fails safely.
- Origin that never completes TLS/connect honors the configured deadline.
- Oversize and slowly dribbled responses cannot bypass caps or grow memory
  without bound.
- Gzip and WebSocket decompression bombs fail within their output budget.
- Existing malformed corpus, property tests, and parser fuzzing remain clean.

## 1.2 Make production composition roots first-class test targets

### Implementation

- Use the shared execution/engine context to make hooks and related dependencies
  required at composition roots rather than optionally lost by callers.
- Cover `bc serve`, standalone API construction, HTTP/2 bridge construction,
  Intruder, Macros, Repeater, and MCP.
- Ensure each configured request/response hook fires exactly once per intended
  exchange and preserves credential redaction.
- Keep module barrel and 400-line conventions while extracting context wiring.

### Required test matrix

`h1 / h2 / Repeater / Intruder / Macro / MCP` crossed with
`request / response / scope / audit / cancellation`, where applicable.

At least one test constructs the real `bc serve` composition root; isolated
manager/session harnesses are not sufficient evidence.

## 1.3 Resolve browser navigation scope contract

Current production recording intentionally does not arm CDP Fetch blocking,
while historical Gate B documentation says out-of-scope navigation is blocked.

### Recommended decision

Preserve ADR-9's simple manual-browsing rule: browsed traffic is forwarded and
flagged, while tool traffic is hard-blocked. Update stale Gate B claims. If hard
navigation blocking is desired, expose it as an explicit setting with clear
production wiring and tests, not as an undocumented default.

### Completion requirements

- Record the decision in an ADR when implemented.
- Make PLAN, README, UI copy, recorder comments, and tests describe the same
  behavior.
- If blocking is retained, test the actual `createBrowserRecorder` wiring and
  the `nav_blocked` event; if removed, delete misleading test-only implications.

## 1.4 Make engine scope verdicts authoritative in the UI

### Implementation

- History uses stored `flow.in_scope` instead of recomputing host-only scope.
- Repeater either relies on the sender's enforced verdict or calls a read-only
  engine scope-check endpoint using the real request parser/router.
- Do not emulate RE2, path rules, or target parsing with native browser RegExp.

### Required tests

- Path-specific include/exclude rules produce matching engine and UI results.
- Subdomain/unanchored valid RE2 patterns behave consistently.
- Invalid patterns never crash capture or UI.
- Out-of-scope send presentation reflects the engine's refusal.

## 1.5 Centralize decoded-flow views

### Implementation

Move decoded-body handling out of the REST serializer into an engine flow-view
module. Use the same bounded view for REST, crawler, passive checks, endpoint
context, and form mutation.

- Decode transfer framing before content encoding.
- Preserve raw stored bytes.
- Treat decoded text as untrusted and cap it.
- Do not create another crawler-specific decoder.

### Required tests

- Chunked + gzip HTML links are discovered by crawl.
- Chunked + gzip forms appear in endpoint context and `set_form`.
- REST render/body behavior is unchanged.
- Binary and malformed content degrade explicitly without aborting a whole scan.

## Gate B — Protocol and wiring **PASS (2026-12-16)**

The HTTP semantic suite, resource-bound tests, production composition-root
matrix, navigation ADR/docs decision, scope parity tests, and all previous
gates pass: **531 tests across 46 files**, lint, and typecheck. No hook, audit,
or scope guarantee depends on a caller remembering an optional registry.

`docs/demos/stage1-verify.mjs` passes interim `1xx`, HEAD/no-body, valid chunk
extensions, and real `bc serve` composition: Repeater, macro, and Intruder all
fire request and response hooks. Design records:
[ADR-29](./docs/adr/adr-029-browser-navigation-scope.md) and
[ADR-30](./docs/adr/adr-030-protocol-correctness-and-decoded-views.md).

---

# Stage 2 — Data integrity and measured performance

**Estimate:** 4–6 implementation days  
**Objective:** make project portability lossless by contract and remove avoidable
work before considering concurrency optimization.

## 2.1 Version and complete project snapshot merge

### Implementation

- Add a snapshot-format/manifest version and table policy.
- Preserve flow fields currently omitted by merge, including `tls_info`, tags,
  notes, and exchange ID where compatible with uniqueness constraints.
- Remap all dependent flow IDs through one map.
- Preserve full browser correlation fields, WebSocket messages, HTTP trailers,
  DOM sinks, OAST evidence, and Repeater POCs according to the manifest.
- Define explicit policy for scope/rules/hooks/macros. Do not silently activate
  imported behavior against live traffic; import disabled or document exclusion.
- Document session-only exclusions such as running Intruder state and audit
  history rather than dropping them silently.
- Add Case Files tables to the manifest design before Stage 3 ships.

### Required tests

Build a golden project containing annotations, TLS data, redirect lineage,
full browser correlation, WS frames, h2 trailers, DOM sinks, OAST interactions,
findings, blobs, and POCs. After export → merge, compare a semantic projection
of every mergeable table. Test intentional exclusions separately and test older
snapshot versions explicitly.

**Stage 2.1 complete (2026-12-16):** snapshot format v1 and legacy v0
compatibility are implemented. Live merge preserves all declared evidence,
imports behavior inertly, and documents session-only exclusions. Golden parity,
collision, legacy-schema, and offline-restore tests pass; the full suite passes
**535 tests across 47 files**, with lint and typecheck clean. Design record:
[ADR-31](./docs/adr/adr-031-versioned-project-snapshots.md). Gate C remains
open until 2.2–2.4 pass.

## 2.2 Enforce MCP output contracts and useful body access

### Implementation

- Use one metadata-only flow summary serializer for list and search tools.
- Remove raw Buffer fields from `search_flows` results.
- Add per-tool output-byte limits and a total tool-result byte budget for code
  mode, enforced in the parent.
- Extend body access with byte ranges, explicit text/base64 encoding, and safe
  JSON Pointer queries for large JSON bodies.
- Return `total_bytes`, `returned_bytes`, and `truncated` so callers never
  mistake a preview for a complete document.
- Apply depth/item/output limits to structured queries; never evaluate body
  content as code.

### Required tests

- Search over near-256-KiB inline and binary bodies returns no wire fields and
  stays within its output contract.
- Large JSON can be queried without parsing a truncated 64-KiB preview.
- Ranged binary reads round-trip exactly.
- Code mode stops or refuses further data when the aggregate result-byte budget
  is exhausted, with an honest cut reason.

**Stage 2.2 complete (2026-12-17):** list/search use one metadata-only
serializer with whole-item 64 KiB bounds. `get_flow_body` provides byte
ranges, base64/text encoding, explicit truncation metadata, and bounded safe
RFC 6901 JSON Pointer access. Code mode enforces an aggregate facade result
budget in the parent and reports `tool_result_bytes`. The full suite passes
**540 tests across 48 files**, with lint and typecheck clean.

## 2.3 Remove History's avoidable full-row/full-list work

### Implementation

- Add list/search summary queries that select only required columns.
- Use keyset pagination or a bounded live window instead of repeatedly loading
  10,000 full rows.
- Coalesce live events over a short refresh window.
- Update the selected flow from targeted events rather than refetching the
  entire list for every event.
- Keep FTS behavior and result counts honest under pagination.

### Required tests and measurements

Create a reproducible benchmark with realistic inline bodies and sustained new
flow events. Measure before/after:

- History query and filter latency;
- UI refresh work under burst traffic;
- proxy-added p95 loopback latency;
- RSS with 10k flows;
- behavior with 200 concurrent connections.

Initial targets remain the existing plan's budgets: filtering around/under
200 ms, proxy-added p95 under 20 ms loopback, and under 500 MB RSS with 10k
flows. Functional caps run in normal CI; performance baselines run on a stable
worker before becoming blocking thresholds to avoid flaky shared-runner gates.

**Stage 2.3 implemented (2026-12-17):** History uses scalar summary queries, a
500-row bounded live window, stable keyset pagination for list pages, offset
pages for FTS results, true FTS match counts, and 100 ms coalescing of flow
events. The full suite passes **543 tests across 49 files**, with lint and
typecheck clean.

Reproducible benchmark (`node scripts/benchmark-history.mjs`, Node
24.14.1/win32-x64, 10,000 flows with 4,096-byte inline bodies, page 500):
full-list fetch 10,000 rows at 222.85 ms p95 versus a 500-row scalar page at
2.91 ms p95; response JSON drops from 135,070,015 to 228,002 bytes per
refresh (592.4x); host+scope filter 78.53 ms p95 and FTS page 16.08 ms p95;
RSS 250.0 MiB. The sequential loopback proxy-added p95 is 0.75 ms (direct
0.60 ms, through-proxy 1.35 ms), meeting the <20 ms target. The separate
200-connection cold-start burst completed all 200 requests, with proxy-added
p95 156.61 ms (direct 144.89 ms, through-proxy 301.50 ms). These are different
measurements: the sequential latency target passes; the saturated cold-start
burst is recorded as follow-up performance work, not hidden.

**Stage 2.4 implemented (2026-12-17):** the Windows portable bundle was rebuilt
and booted successfully: authenticated `/v1/flows`, credential-free CSP UI
shell, RE2 + SQLite scope creation, and sitemap all passed. A new raw-CDP
packaged-browser smoke proves the real Chrome workflow History → Repeater
response → project save/load against the built UI and bundled engine
(`scripts/package-smoke-browser.mjs`). It passed on win32-x64. Full lint,
typecheck, and **543/543 tests across 49 files** also pass.

## 2.4 Strengthen release verification

- Keep Ubuntu lint, typecheck, tests, and parser fuzzing.
- Add a packaged-bundle boot check on Windows, the platform with native-addon
  and launcher complexity already observed in the project.
- Add one real-browser critical workflow smoke test against the packaged UI:
  History → Repeater → response → project save/load.
- Run live Juice Shop/DVWA demos only in the local lab, never as uncontrolled CI
  traffic to external systems.
- Record benchmark and package evidence with the release, without committing
  databases, CA material, browser profiles, or runtime logs.

## Gate C — Data and performance PASS

Gate C requires semantic snapshot parity, bounded MCP outputs, useful large-body
access, measured History improvements, packaged smoke verification, and all
previous gates. Performance results must include environment and dataset details.

**Gate C PASS (2026-12-17):** all four Stage 2 slices and the previous gates
pass. The full suite is **543/543 across 49 files**, lint and typecheck are
clean, the Windows portable bundle boots, and the packaged real-browser
History → Repeater → response → project save/load smoke passes. Snapshot
semantic parity and legacy v0 behavior are covered. MCP list/search outputs are
bounded, large-body ranges and JSON Pointer access work, and code-mode tool
results have a parent-enforced aggregate byte budget. History measurements
and the separate sequential/burst proxy results are recorded above.

---

# Stage 3 — Case Files / Evidence Graph

**Estimate:** 8–12 implementation days  
**Objective:** differentiate burpclone by preserving the investigation and its
proof, not merely its traffic.

## 3.1 Minimal durable model

Use three concepts; avoid conflating operator investigations with automatic
passive findings:

1. **Investigation** — title, summary, severity, status, notes, remediation,
   created/updated timestamps.
2. **Evidence link** — references a flow, OAST interaction, DOM sink, passive
   finding, or Repeater POC with a role such as `baseline`, `proof`, or
   `retest`.
3. **Flow relation** — explicit relationships such as `derived_from`,
   `retest_of`, and `redirected_to`; retain existing redirect behavior while
   providing a general investigation lineage.

Suggested status flow:

```text
draft → confirmed → retested → fixed
                 ↘ reopened ↙
```

Validate polymorphic evidence references in the engine and enforce existence,
ownership, and allowed transitions consistently. Raw evidence stays immutable;
case metadata is editable and auditable.

**3.1 complete (2026-12-17):** migration 022 implements the three concepts,
the case service enforces existence and lifecycle transitions, and all case
writes are audited. Design record:
[ADR-32](./docs/adr/adr-032-case-files-evidence-graph.md).

## 3.2 Vertical UI slice

Deliver one complete journey rather than a broad dashboard:

1. History → **Create case from flow**.
2. Repeater → **Attach as proof** or **Attach as retest**.
3. Case detail → title/status/notes plus a chronological evidence timeline.
4. Link OAST callbacks, DOM sinks, and passive findings where relevant.
5. Retest explicitly through the shared sender; no automatic replay.
6. Compare retest with baseline and record the operator's verdict.
7. Export a deterministic Markdown report.

A small case list/status view is sufficient initially. Do not build a general
project-management system.

**3.2 complete (2026-12-17):** the UI has a Cases tab with list/detail,
editable case metadata, evidence attachment, chronological timeline, relations,
and export. History creates a case from a selected flow; Repeater attaches a
response flow as proof or records one explicit retest.

## 3.3 Guarded MCP integration

Add a minimal tool set such as:

- `create_case`;
- `attach_evidence`;
- `get_case`;
- `record_retest`;
- `export_case`.

Every new tool gets schema validation, end-to-end tests, documentation coverage,
bounded output, and the all-tools registration guard. MCP may materialize and
attach evidence, but a retest still passes through scope, execution budget,
audit, and cancellation. `save_poc_to_repeater` remains a non-sending hand-off;
allow a parked POC to become case evidence without sending it.

**3.3 complete (2026-12-17):** all five Case Files tools are registered,
documented, and covered by `tests/mcp-cases.test.js` plus the all-tools and
documentation guards. The MCP surface is now 32 tools.

## 3.4 Evidence-safe report export

Markdown v1 includes:

- title, severity, status, summary, and remediation;
- ordered reproduction steps and evidence roles;
- flow IDs, UTC timestamps, methods, targets, statuses, and redirect lineage;
- request/response hashes and explicit truncation/fidelity labels;
- linked OAST/DOM/passive evidence;
- retest comparison and final verdict.

Credential headers and known sensitive values are redacted by default. Report
content treats all target data as text, never active Markdown/HTML. Export must
not silently claim that a body is complete when it was truncated.

**3.4 complete (2026-12-17):** report export is deterministic and
metadata-only, with escaped Markdown, evidence roles, lineage, UTC times,
SHA-256 request/response hashes, truncation/fidelity labels, OAST/DOM/passive
metadata, retest comparison counts, and the verdict. Raw bodies, credential
headers, DOM values, and OAST headers are excluded.

## 3.5 Case persistence and demonstration

- Include investigations, evidence links, and flow relations in snapshot policy
  and semantic parity tests.
- Add a re-runnable local-lab demo: baseline → mutation → proof → case →
  retest → Markdown export → snapshot merge.
- Use a non-destructive local fixture for the required test; a Juice Shop/DVWA
  demo is optional supporting evidence, never a production test.

**3.5 complete (2026-12-17):** snapshot format advances to v2; investigations,
evidence links, and flow relations are mergeable with polymorphic ID remapping.
`docs/demos/stage3-case-verify.mjs` passes the local workflow and proves
snapshot merge parity.

## Gate D — Investigation workflow PASS

A user and an MCP client can each reconstruct the same case from persisted
evidence. After snapshot merge, the case timeline, evidence references, and
report remain intact. No report contains configured secrets, and no retest can
bypass the shared execution context.

**Gate D PASS (2026-12-17):** REST and MCP share the case service; the
real-browser critical workflow remains covered by the Stage 2.4 packaged smoke,
while the new service/REST/MCP suites and local snapshot demo cover Case Files.
Reports exclude raw secrets and raw bodies, snapshot merge remaps every
polymorphic evidence ID, and explicit retests use the shared sender. The full
suite passes **550/550 tests across 52 files**, with lint and typecheck clean.

---

# Stage 4 — Advanced discovery and authorization workflows

**Status:** complete as an optional follow-up after Gates A–D; not required for
the first Phase 2 release  
**Start only after:** Gates A–D

## 4.1 Browser-backed SPA discovery

Use existing Chromium/CDP rather than expanding the HTML regex crawler:

- load a bounded number of same-origin pages;
- collect actual XHR/fetch/resource traffic;
- start with **no clicking** and no form submission;
- classify this as tool-initiated browsing, so the same scope, request budget,
  audit, and cancellation context applies;
- expose discovered flows through existing History, Sitemap, and Cases.

Acceptance: a local SPA fixture yields its real API routes without executing
out-of-scope navigation or exceeding navigation/request budgets.

**4.1 complete (2026-12-17):** a dedicated headless CDP session loads bounded
same-origin documents, reads anchors only, and intercepts every request before
the network. Same-origin in-scope requests continue; out-of-scope requests and
budget-exceeded requests are failed. Pages and allowed resources share one
execution context and audit trail. The service and MCP/REST contracts are
covered by `tests/discovery.test.js` and `tests/advanced-tools.test.js`; the
local real-Chromium SPA fixture in `docs/demos/stage4-advanced-verify.mjs`
passes and proves an in-scope API route is observed while the out-of-scope
request is blocked within the navigation/request budgets.
Design record: [ADR-33](./docs/adr/adr-033-advanced-discovery-and-authorization.md).

## 4.2 Authorization comparison matrix

Build on Cases and the shared sender:

- replay one captured request as anonymous and as explicitly configured roles;
- keep credentials out of reports and discovery listings;
- compare status, length, and structured response differences against baseline;
- attach divergent flows as case evidence;
- require explicit operator action and scope for every matrix run.

Acceptance: a local multi-role fixture demonstrates a horizontal/vertical
authorization discrepancy without storing secrets in exported evidence.

**4.2 complete (2026-12-17):** anonymous and role replays use the shared
sender with one execution context. Credential headers are stripped before role
headers are applied, and results/evidence expose role names and flow ids only.
Status, body length, and body-only differences determine divergence; divergent
flows can be attached as case proof. Covered by `tests/authz.test.js` and
`tests/advanced-tools.test.js` against a local multi-role fixture. The full
suite passes **557/557 tests across 55 files**, with lint and typecheck clean.

**Live verification hardening (2026-12-17):** two reruns of the real-Chromium
SPA demo exposed startup races: navigation could outrun `Fetch.enable`, and a
fast loopback load event could arrive before its waiter was registered. CDP now
awaits attachment setup before tool-driven navigation, and discovery subscribes
to `load` before navigating. Two regression tests were added; the demo passes
with 2 pages, 5 allowed requests, and 1 out-of-scope request blocked. The final
suite is **559/559 across 55 files**, with lint and typecheck clean. See
[the local verification report](./docs/reports/2026-12-17-local-verification.md).

---

## 5. Testing strategy for Phase 2

The next quality improvement is not simply adding more tests. It is adding the
missing **layers and invariants**.

| Layer | Required addition |
| --- | --- |
| Unit | Redirect credential policy, response semantics, scope behavior, bounded decoders, report redaction |
| Integration | Macro exactly-once, sender budget/audit/abort, decoded-body consumers, MCP output shape and size |
| Composition root | Real `bc serve`, recorder, h2, hooks, API authentication, and execution-context wiring |
| Adversarial | Host/Origin attacks, read-only code-mode crawl, decompression bombs, dead-link crawl, malicious report content |
| Data parity | Full dependent-table snapshot fixture and versioned manifest exclusions |
| Browser smoke | Packaged UI critical workflow and actual scope presentation |
| Performance | Reproducible 10k-flow, burst-event, concurrency, and memory measurements |
| Lab demo | Non-destructive, re-runnable local evidence for each gate |

Every bug fixed in Stages 0–2 starts with a regression test that fails against
the old behavior. Test counts are informational; the gate is the invariant.

---

## 6. Engineering and documentation rules

- Node.js ESM only; plain JS + JSDoc in `engine/`, TypeScript in `ui/`.
- Every new engine module directory includes an `index.js` barrel.
- Non-test source files remain under the enforced 400-line ratchet.
- Preserve raw bytes before parsing; never trade byte fidelity for convenience.
- Safety remains in the engine and composition roots, not MCP prompts or UI.
- New REST/MCP behavior uses versioned/explicit schemas and bounded responses.
- Dependencies are proposed per milestone and installed only after approval.
- ADRs are written when the implementing milestone completes, including the
  API credential model, navigation-scope decision, execution context, snapshot
  manifest, and Case Files model.
- Update `PLAN.md`, `README.md`, `docs/mcp.md`, and tool-count guards when a
  feature actually ships; mark themes as already implemented rather than doing
  them again.
- Do not commit CA/private keys, browser profiles, databases, blobs, tokens,
  runtime state, or logs.
- No commits unless explicitly requested; keep any requested commits small and
  scoped to a milestone.

---

## 7. Deferred decisions and explicit cut order

If schedule pressure appears, cut in this order:

1. Authorization matrix.
2. Browser-backed SPA discovery.
3. Case report enhancements beyond Markdown.
4. Rich Case dashboard/grouping; keep the basic investigation timeline.
5. Performance work beyond meeting the documented budgets.

Do **not** cut:

- macro exactly-once behavior;
- redirect credential stripping;
- REST/WS trust boundary;
- actual network budget, cancellation, and audit;
- protocol/resource bounds;
- snapshot integrity;
- MCP output contracts;
- composition-root regression tests.

The extension manager remains deferred until the API and execution capability
model are stable. Themes need only a documentation correction because the UI
already has light/dark switching.

---

## 8. Final release definition for Phase 2

Phase 2 is complete when a reviewer can:

1. run the full test, lint, typecheck, fuzz, and packaged smoke suites;
2. verify that one user action produces exactly one intended network side effect;
3. prove that credentials, scope, budgets, cancellation, and audit hold across
   every production send path;
4. import a project without losing declared evidence;
5. exercise History at the documented scale with published measurements;
6. create a finding from real traffic, attach proof, retest it, export a
   redacted report, restore the project, and reproduce the same investigation;
7. perform all AI-assisted steps through bounded MCP tools without Chat or an
   autonomous scanner.

At that point burpclone is no longer only a strong Burp-style clone. It is a
**trustworthy, evidence-centered web pentest workbench** with a product reason
to exist beyond feature parity.
