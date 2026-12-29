# Project Plan: Burp Clone + Integrated Browser + MCP

Oct 21, 2026 · @phuong_linh

**Current product state (2026-12-29):** the Burp-style clone is complete and
the **MCP server is the sole AI integration surface**. The built-in Chat,
active scanner, and autonomous-agent surfaces were removed on 2026-11-25 after
they did not justify their product surface; the engine-side scope guards,
shared sender, and audit trail remain live through MCP. Phase 2 Stages 0–3
have passed Gates A–D: local API authentication and shared network execution
context, protocol correctness and production wiring, versioned snapshot
parity, bounded MCP access, measured History improvements, packaged
verification, and Case Files evidence workflows (ADR-27–32). **Phase 3
("Accountable Autonomy") is complete** — contract-gated agent chains with
write-ahead intent and operator approval, verdict rules over redacted
evidence, POC v1 replay templates, the retest pack, and the offline evidence
bundle (ADR-34–39). **Phase 5 (WebSocket parity) is complete** — WS
interception, WS Match & Replace, the guarded operator-only WS Repeater, and
the `get_ws_messages` evidence read tool (ADR-42/43); the gate records and
plan live in [PLAN.phase5.md](./PLAN.phase5.md) and the surfaces in
[docs/websocket.md](./docs/websocket.md).

The v5 roadmap below is preserved as the implementation history that produced
the current product. Historical Chat/agent milestones remain in the record,
but they are **not current UI features**.

## Changes from v4

| # | Change | Applies to |
| --- | --- | --- |
| 1 | **Roadmap reorder: Phase 3 (chatbot) → final phase.** S1 spike moves with it (its go/no-go only matters right before the chatbot is built) | Roadmap, Gates |
| 2 | **Gate B redefined:** was "after M8 (chatbot)", now "after M7 — clone usable end-to-end without AI". MVP success criteria 1–3 stay with Gate B; criteria 4–5 (chatbot) move to Gate C | Gates, Goals |
| 3 | Principle 13 amended: HAR import stays early (✅ done), S1 no longer runs before heavy UI | Principles |
| 4 | Schedule-pressure cut order simplifies: the AI phase is already last — cutting it never touches the clone | Risks |

Progress marks: **M0–M2b are DONE (Gate A PASS, 2026-10-21); M3–M7 are DONE (Gate B PASS, 2026-10-25); M9, M10, M12 are DONE (2026-10-29 → 2026-11-02); M8 is DONE (2026-11-10); M11 is DONE (Gate C PASS, 2026-11-11).** M8/M11 are historical delivery records; their Chat UI was subsequently removed.

## 1. Goals and Success Criteria

**Goal:** a locally-run web pentest tool — the Burp clone — that captures, edits, replays, and stores HTTP(S) traffic, with an isolated Chromium browser pre-wired with proxy and CA. AI integration is optional and lives in the **MCP server**, operating through the same guarded tools and engine-enforced safety limits as the web UI.

**Gate B — the clone is done when all core criteria pass:**

1. One command opens the isolated browser; browsing an HTTPS lab shows no certificate warnings; History contains full raw bytes.
2. Intercept, Match & Replace, Repeater, and Decoder all work correctly; malformed requests are sent byte-for-byte intact.
3. The browser supplies context the proxy cannot see (tab, initiator, resource type); manually browsed traffic is forwarded, recorded, and flagged by scope, while tool traffic is hard-blocked (ADR-9/ADR-29).

**Gate C — the historical Chat assistant was done when additionally:**

4. The read-only chatbot answers History questions correctly (meets the threshold on the eval set, proposed 90%) without stuffing response bodies into context.
5. Every chatbot action is recorded in the audit log; a tricked agent is still blocked by the engine.

Gate C remains a historical delivery record. The current MCP surface must uphold
the same engine-side guarantees: scope enforcement, budgets, and audit logging.

**Dual goal (ADR-12):** the project is both for learning (HTTP, TLS, proxies) and for shipping a product. When the two conflict, learning wins: the hand-written parser and TLS MITM were intentional, not plan errors. With the v5 reorder, the product-first path and the learning path agree until the AI phase — the S1 spike runs right before the chatbot is built and keeps the honest exit ramp.

| Group | Contents |
| --- | --- |
| Core clone | HTTP/HTTPS MITM proxy with WebSocket passthrough and HTTP/2, History + Scope + search, HAR import, Intercept, Match & Replace, Repeater, Decoder, browser launcher + CDP |
| Parity expansion | Intruder, Session/Macros + full Sitemap + Comparer, hooks + export, OAST, browser bridge, project storage |
| Current AI integration | MCP server: read/discovery/materialization tools, guarded sends, Repeater hand-off, and code mode |
| Historical AI phase | S1 spike → read-only chatbot (M8) → write-capable chatbot + guardrails (M11); delivered and later removed from the product |
| Out of scope | Compatibility with Burp project/extension files, an unattended active scanner, a domain-based OAST server, mobile cert-pinning bypass, forking Chromium source |

## 2. Core Principles

1. **Engine is decoupled from UI.** The API is the single contract; the UI, CLI, and MCP are clients.
2. **Raw bytes are the source of truth.** Parsed objects are views only; `parse → serialize` must reproduce the original bytes exactly.
3. **One pipeline:** `capture → scope → match & replace → intercept → forward → record`. Repeater, Intruder, and the browser all share this path.
4. **Reuse everything:** Intruder = Repeater × N; Sitemap is a view over History; Comparer serves Intruder too.
5. **Event-loop native from the start.** CPU-heavy work moves to `worker_threads` once measured. Exception: safety limits (RE2, zlib `maxOutputLength`, size caps) ship on day one.
6. **Safety lives in the engine, not in prompts:** hard scope, budgets, audit logging, and guarded shared-send paths.
7. **Everything from the target is untrusted:** against the UI (XSS), against an MCP client/model (prompt injection), and against the proxy itself (oversized responses, broken chunked encoding, decompression bombs).
8. **Tools return summaries, not dumps.** An MCP client can request details when needed.
9. **The browser is just one traffic source:** isolated profile and CA; never install the CA into the OS trust store; never fork Chromium.
10. **Vertical slices:** each milestone runs end-to-end and has a demo script.
11. **Two-tier scope (ADR-9):** manually browsed traffic is always forwarded, recorded, and flagged `in_scope = false`; tool-initiated traffic is hard-blocked when outside scope.
12. **Record major decisions as ADRs** so future-you knows why.
13. **Core before AI:** the clone shipped and polished first; MCP was added after it. HAR import landed early (✅ M2b), so the AI integration had real traffic available.

## 3. Architecture and Stack

The v4 decisions remain the foundation, with the current stack as follows: Node.js 24 LTS (JS ESM + JSDoc, `tsc --checkJs`), a hand-written lenient parser over raw sockets, `node:tls` + `@peculiar/x509` (SNICallback MITM), `node:http2`, `better-sqlite3` (migrations + blob files + FTS5), Fastify + zod, Chrome for Testing pinned via `@puppeteer/browsers`, `@modelcontextprotocol/sdk`, vitest + fast-check + jazzer.js, pnpm workspaces + Biome + GitHub Actions. The former LLM SDK/Chat layer is no longer part of the shipped product.

```
       Web UI              CLI              external MCP client
          │                 │                       │
          └─────────────────┴───────────────────────┘
                            │
                Engine API (REST · WebSocket · MCP)
   ┌────────────────────────┴─────────────────────────────┐
   │ Pipeline: scope → rules → intercept → sender         │
   │ Proxy: listener · TLS MITM · HTTP/2 · WS passthrough │
   │ Browser controller: launcher · CDP · MV3 bridge      │
   │ Import: HAR                                         │
   │ Tools: repeater · intruder · macros · OAST ·        │
   │        decoder · comparer · passive checks · export │
   │ Store: SQLite + blob files + project snapshots       │
   └────────────────────────┬─────────────────────────────┘
        proxy :8080 │ │ CDP (localhost only)
     isolated Chromium
```

**ADRs:** ADR-1 Node.js ESM + event loop (✅ recorded); ADR-2 hand-written parser (✅ recorded); ADR-3 better-sqlite3 + blob files (✅ recorded); ADR-4 Fastify + zod single schema source (✅ recorded); ADR-5 force HTTP/1.1 (✅ recorded; revised by ADR-19); ADR-6 stock Chromium + flags + CDP (✅ recorded); ADR-7 guardrails in the engine (✅ recorded); ADR-8 JS + JSDoc engine / TS UI (✅ recorded); ADR-9 two-tier scope (✅ recorded); ADR-10 raw CDP over Playwright connectOverCDP (✅ recorded); ADR-11 RE2 for untrusted regex (✅ recorded); ADR-12 dual goal, learning first on conflict (✅ recorded); ADR-13–ADR-29 (✅ recorded; ADR-16/20/21/22/23 are historical or partly superseded; ADR-29 clarifies current browser navigation scope).

## 4. Data Model

Current migrations run through **021**. The active schema covers `scope_rule`,
`flow` (append-only, with `state`/`error`/`*_body_ref`/`in_scope`/`fidelity`
and `parent_flow_id`), `flow_text`, `flow_trailer`, `conn_event`,
`browser_event`, `dom_sink_event`, `ws_message`, `rule`, `audit_log`, `macro`,
`intruder_job`/`intruder_result`, `passive_finding`, `hook`, and
`repeater_poc`.

The removed Chat/agent/scanner surfaces left historical migrations 008/009
and 012, 016–018. Migration **017** dropped the scanner tables, **018** dropped
the agent definitions/tasks, and **020** dropped `chat_session`,
`chat_message`, and the empty `project` table. Old databases therefore keep
their migration history, but current code writes none of those features.

Data rules: raw bytes are stored before parsing; FTS5 indexes decoded text up
to 256 KB and larger bodies live in the content-addressed blob store; project
snapshots preserve flows, findings, and supporting state without relying on
the old single-row `project` table.

## 5. Engine API and MCP Tools

The engine is the contract. The web UI, CLI, and MCP server are clients of
the same REST/WS core and the same shared sender. MCP exposes **41 tools**
over stdio: 19 read tools, the Case Files set (`create_case`, `get_case`,
`attach_evidence`, `record_retest`, `export_case`), the contract-gated chain
set (`plan_chain`, `run_chain`, `get_chain`, `verify_chain`, `cancel_chain`),
`list_verdict_rules` and `list_role_profiles`, the advanced-discovery tools
(`discover_spa`, `get_endpoint_context`, `run_authz_matrix`), `mutate_flow`,
`run_passive_scan`, `crawl_target`, `send_request`, `save_poc_to_repeater`,
and the code-mode pair `run_code` + `get_code_api`. The complete tool
reference and code-mode threat model live in [docs/mcp.md](./docs/mcp.md) and
[docs/code-mode.md](./docs/code-mode.md).

**Shipped REST/WS surface** (all under `/v1`, registered from
`engine/api/routes/`):

| Area | Endpoints |
| --- | --- |
| Flows | list/detail/body/render/WebSocket frames/trailers, patch, bulk delete |
| Scope | list/create/patch/delete |
| Import / project | HAR import; snapshot export/import |
| Rules / intercept | rule CRUD; intercept list/enable/forward/drop |
| Repeater | send, POC park/list/claim, decoder |
| Intruder | job create/list/detail/results/pause/resume/cancel |
| Macros | CRUD, token resolution, run |
| Sitemap / comparer / passive | sitemap, compare, passive scan/findings |
| Browser | open, tabs, events, DOM sinks, send-to-Repeater |
| OAST | payload create/list, interaction list/delete |
| Hooks | list/create/patch/delete |
| Export | curl/Python request export |
| Events / audit | WebSocket `/v1/events`, audit entries, connection events |

Every tool-initiated request goes through the one shared sender
(`engine/pipeline/sender.js`). `send_request` submits caller-supplied raw
requests, `save_poc_to_repeater` parks them for operator review, and
`crawl_target` performs bounded same-origin GETs; scope, flow recording, and
audit behavior are identical to the web UI's.

## 6. Detailed Roadmap (v5 order)

Gates: **Gate A** after M2 — ✅ **PASS 2026-10-21** · **Gate B** after M7 — ✅ **PASS 2026-10-25 (clone usable end-to-end without AI)** · **Gate C** after M11 — ✅ **PASS 2026-11-11**.

| Milestone | Estimate (weeks) | Status | Gate |
| --- | --- | --- | --- |
| M0 Foundation | 1 | ✅ done | |
| M1 Proxy + Parser + Raw Storage | 2 | ✅ done | |
| M2 HTTPS MITM + WS passthrough | 2.5 | ✅ done | Gate A ✅ PASS |
| M2b HAR import | 0.5 | ✅ done | |
| M3 Browser Launcher | 1 | ✅ done | |
| M4 API + Basic UI | 3 | ✅ done | |
| M5 Intercept + Match & Replace | 1.5 | ✅ done | |
| M6 Repeater + Decoder | 1 | ✅ done | |
| M7 Browser CDP (raw CDP, no screenshots/DOM snapshots) | 2 | ✅ done | **Gate B ✅ PASS** |
| M9 Intruder (conditional) | 2 | ✅ done | |
| M10 Macros + full Sitemap + Comparer | 2 | ✅ done | |
| M12 MCP, hooks, export, polish | 2.5 | ✅ done (perf tuning deferred until measured) | |
| **S1 chatbot-on-HAR spike** | 1 | ✅ GO 2026-11-09; historical | Go/no-go for the former AI phase |
| M8 Read-only chatbot | 2.5 | ✅ delivered 2026-11-10; UI removed 2026-11-25 | |
| M11 Write-capable chatbot + guardrails | 2.5 | ✅ delivered; UI removed 2026-11-25 | **Gate C ✅ PASS (historical)** |

All estimates and milestone rows are historical. The current product has no
built-in Chat, scanner, or autonomous-agent surface; MCP is the AI interface.
The only roadmap items still open are themes and an extension manager (§11).

### Phase 1. Proxy Core — ✅ COMPLETE

M0/M1/M2/M2b shipped and verified (Gate A PASS 2026-10-21; see `docs/adr/gate-a-record.md` for criteria, evidence, and the bugs the gate caught). Highlights shipped: lenient byte-exact parser/serializer (fuzz-clean), TLS MITM with per-SNI leaves + full chain + no-MITM list, WebSocket passthrough, 1xx handling, migrations + blob files + FTS5, batched writes, self-loop guard, HAR import + `/v1/import`, hardening from real Gate A browsing.

### Phase 2. Manipulation Tools — ✅ COMPLETE

**M3. Browser Launcher (1 week) — done**

- Chrome for Testing pinned and downloaded via `@puppeteer/browsers` (✅ already proven manually during Gate A), temp profile per run, compute CA SPKI pin, flags: `--proxy-server`, `--proxy-bypass-list=<-loopback>`, `--ignore-certificate-errors-spki-list` (plain RFC 7469 base64 — no `sha256/` prefix, see Gate A record), `--disable-quic`, `--disable-background-networking`, fresh `--user-data-dir` every run.
- `bc browser open` command (CLI via `bin` field); profile cleanup on close.
- *Done when:* ✅ one command opens the browser; HTTPS lab shows no warnings; localhost goes through the proxy; no UDP/443 escapes the proxy.

**M4. API + Basic UI (3 weeks) — done**

- Fastify REST + `@fastify/websocket` `/events`; zod generates validation + OpenAPI docs; UI: virtualized History, raw/pretty/hex viewer, filters (scope, method, status, MIME, `in_scope`) + FTS search, scope editor, Open Browser button, out-of-scope badge.
- Safe response rendering (text or sandboxed iframe), strict CSP on the UI.
- *Done when:* ✅ 10k flows scroll smoothly; filtering under ~200 ms; a response containing `<script>` does not execute.

**M5. Intercept + Match & Replace (1.5 weeks) — done**

- Queues for request and response (Promises as gates); forward/drop/edit; auto-forward on timeout; rule engine on **RE2** (regex, ordering, enable/disable), applied per scope; size caps before regex runs.
- Two-tier scope enforced in the sender: tool-initiated out-of-scope requests are blocked.
- *Done when:* ✅ UI edits reach the real server; rules apply in the configured order; intercepting one connection does not stall others; ReDoS-style patterns do not hang the event loop (tested).

**M6. Repeater + Decoder (1 week) — done**

- Repeater: tabs, per-tab history, shared sender, flows stored with `source = repeater`, optional follow redirects, Send to Repeater from History.
- Decoder: base64/hex (`Buffer`), URL, HTML entities, gzip (`node:zlib`), JWT (hand-rolled — no `jose`, since M6 only decodes).
- *Done when:* ✅ malformed requests are sent intact; JWTs decode correctly; Repeater flows appear in History.

**M7. Browser CDP (2 weeks) — done 2026-10-25**

- ~~1–2 day spike before committing~~ — replaced by a direct ADR-10 decision (raw CDP): the M7 surface is 4 domains, not worth Playwright.
- Session manager (connect), tab list, `browser_event` storage, cache disabled. Shipped: correlation by method+host:port+path FIFO with `confidence`, `GET /v1/browser/tabs` + `/v1/browser/events`, UI Browser tab + correlation line in the flow detail. Current production recording is observation-only under ADR-29; the optional low-level CDP `Fetch` navigation-block helper is not wired.
- Deferred to post-MVP: reconnect, screenshots, truncated DOM snapshots.
- *Done when (current contract):* browser context correlates with proxy flows; manually browsed out-of-scope traffic is forwarded, recorded, and flagged; tool sends are hard-blocked; profiles are cleaned on close. The historical 2026-10-25 Gate B run recorded Juice Shop 45/45 and local-origin 28/28 correlations and exercised the then-active navigation block; see [gate-b-record](./docs/adr/gate-b-record.md) and [ADR-29](./docs/adr/adr-029-browser-navigation-scope.md).
- **Gate B (clone usable end-to-end without AI): ✅ PASS 2026-10-25** — M3–M7 criteria and evidence in `docs/adr/gate-b-record.md`.

### Phase 3. Clone Parity Expansion

**M9. Intruder (2 weeks, conditional)** — ✅ done 2026-10-29

- `§…§` templates; Sniper and Pitchfork; payloads from files, ranges, and manual lists; prefix/suffix/encode/hash processors; concurrency + rate + delay (small worker pool over the shared sender); pause/cancel.
- Baseline diff, grep match/extract, sortable results table, writes to `intruder_result`.
- *Done when:* DVWA brute force finds the correct pair; 1,000 requests run stable with no connection leaks; cancel stops in under ~1 second.
- *If Intruder is dropped:* remove M9, the two intruder tables, and the `run_intruder` tool; no other milestone changes.
- *Delivered:* `engine/tools/intruder/` (template, payloads, pool, diff, manager) over the shared `sendRaw()`; migration 004 (`intruder_job`, `intruder_result`); `/v1/intruder/*` REST + `intruder` WS events; an Intruder tab in the UI.
- *Done when:* ✅ verified 2026-10-29 by `docs/demos/m9-intruder-verify.mjs` — pitchfork and sniper both find the correct credential pair (grep match + extract), 1,000 requests complete with every result recorded and no leaked socket, cancel lands in ~60 ms. **Against the real DVWA lab** (`node docs/demos/m9-intruder-verify.mjs http://localhost:4280`): the Intruder brute-forces DVWA's own login form and finds `admin`/`password`.

**Design constraints for M9/M10 (settled by the M6–M7 code, 2026-10-28):**

- **One send path, no second one.** M9/M10 must reuse `sendRaw()` / `sendOne()` in `engine/pipeline/sender.js`. That function is the single choke point where the ADR-9 tier-2 scope hard block, byte-exact flow storage, FTS text recording and the live WS bus all meet. A separate send path would bypass `matchScope()` (violating ADR-7/ADR-9) and stop recording flows (violating the one-pipeline principle). Plan principle 4 — *"Intruder = Repeater × N"* — is a hard constraint, not a slogan.
- **Schema gap.** ~~`intruder_job`/`intruder_result` (M9)~~ — closed by migration 004 (M9). `macro` (M10) still has no table; it needs migration 005. `flow.source` already accepts `intruder`, so no change to the flow table was required.
- **Cancellation is missing.** ~~`sendOne()` has no abort signal~~ — closed by M9: `sendOne()`/`sendRaw()` take an `AbortSignal`, destroy the socket on abort, and mark the flow **`aborted`** (not `error` — an aborted request was never answered, so `error` would be a lie).
- **Rules/intercept on the tool path — decided for M9 (2026-10-29):** Intruder traffic does **not** run Match & Replace or Intercept, exactly like the Repeater. Rationale: the tool path is explicitly "send these bytes as written", M&R is configured for the *proxy* path in Burp-like setups, and a rule that rewrites bodies would fight the payload substitution (and the Content-Length re-framing M9 does). The baseline stays deterministic because it is the *same* template rendered without payloads. If a user wants rules on tool traffic, that is a separate decision for M10.
- **Follow the code, not the diagram.** `engine/tools/repeater.js` is still an empty `export {}` stub — the shipped Repeater logic lives in `engine/pipeline/sender.js` + `POST /v1/repeater/send`. M9's own module (`engine/tools/intruder/`) is already stubbed and matches the plan layout, so it should hold the payload/templating/worker-pool logic while the sending itself stays in `sender.js`.

**M10. Macros + Full Sitemap + Comparer (2 weeks)**

- Login macros re-run, extract CSRF/tokens, applied to Repeater (and Intruder if present); Sitemap built from flows, replacing M8's lite version; Comparer diffs requests/responses, replacing M8's text diff.
- *Done when:* Repeater works against an app with dynamic CSRF tokens; the sitemap matches History.
- *Constraint:* macros re-run through the same shared sender (see M9 constraints above); the extracted token is substituted into the request bytes *before* the sender sees them, so the scope block still applies to the final target.

**M12. MCP, Hooks, Export, Polish (2.5 weeks, then ongoing)**

- MCP server via `@modelcontextprotocol/sdk` sharing the same tool set (works without the chatbot — external MCP clients get the same tools), `on_request`/`on_response` hooks, export to curl and Python `requests`.
- Passive checks (missing security headers, cookies missing HttpOnly/Secure, version disclosure), performance tuning (move measured hot regex/body work to `worker_threads`), docs for installing and removing the CA.
- *Done when:* an external MCP client can use the same tool set; a newcomer goes from README to running in ~15 minutes.

### Phase 4. AI Assistant — HISTORICAL (delivered, then removed from the product)

The Chat feature below records the M8/M11 implementation and its Gate C
evidence. The built-in Chat, active scanner, and autonomous-agent surfaces were
removed on 2026-11-25; they are **not current UI features**. Their durable
contributions remain in the engine: the shared sender, two-tier scope,
confirmation/audit concepts, and the M11 guardrails now protect MCP traffic.
MCP code mode (ADR-26) is the current AI integration surface.

**S1. Chatbot-on-HAR Spike (1 week, throwaway code)**

- Code lived in `spikes/s1_chatbot_har` (deleted 2026-11-12 — M8's eval superseded it; the crawl fixture moved to `data/s1-crawl/` with rebuild scripts in `docs/demos/m8-eval-collect*.mjs`): Vercel AI SDK + `search_history` and `get_response` (with `max_bytes`) over a database with an imported HAR. No UI needed yet.
- Prepare 15 real questions about the traffic (list endpoints with `id` parameters, explain a JWT, compare two responses) and measure: correct answers, tokens per question, tool calls per question.
- *Go when (proposed thresholds):* roughly 70% correct without dumping bodies, and you can see yourself using it. Record the outcome as ADR-S1.
- *No-go or lukewarm:* accept the project leaning toward the learning goal per ADR-12 — the clone itself is already complete and useful by this point (the v5 reorder makes the no-go cost tiny).

**M8. Read-Only Chatbot (2.5 weeks)**

- `LLMProvider` via Vercel AI SDK: at least one cloud provider and one local (OpenAI-compatible endpoint — Ollama or LM Studio); tool registry derives AI tool schemas from the same zod definitions used by the API; agent loop with a round cap, streaming, per-tool-call display.
- Read tools (section 5), UI context pinning, `<untrusted_http_data>` wrapper, structure-aware truncation, audit log, conversations stored per project. `get_sitemap` and `diff_responses` in lite form.
- Redact Authorization/Cookie/tokens in headers, bodies, DOM, and screenshots when using cloud providers. Chat UI never renders remote images or links.
- Eval set of 20–30 questions on a fixed HAR, each with automated assertions (which tools were called, whether results contain the correct values). Re-run as regression whenever the model or prompt changes.
- *Done when:* the eval set meets the threshold (proposed 90%, adjust after the first run); no tool output exceeds size limits; every tool call appears in `audit_log`; evals run with the local provider too.

**M11. Write-Capable Chatbot + Guardrails (2.5 weeks)**

- Write tools (section 5), confirmation screen showing the exact request about to be sent, hash of the displayed content matched against the actual request, request/tool-round budgets, read-only mode by default, scope enforcement in the engine.
- Injection test suite: lab server returns content instructing the agent to call out-of-scope hosts, send data-modifying requests, or embed markdown images/links to exfiltrate data through the chat UI.
- *Done when (Gate C):* a tricked agent is still blocked by the engine; every write action has a confirmation record in the audit log; the markdown-exfiltration test passes.
- *Delivered:* `send_request` as the single write tool, unlocked only for sessions switched to write mode (`PUT /v1/chat/sessions/:id/mode`, migration 009 — `mode`, `write_used`, `write_limit`, default 20 sends). Gate order, all engine-side (ADR-7): session mode + budget (fresh row read) → user confirmation (the turn parks on an in-memory card; 5-min timeout / turn abort / mode-flip mid-card all auto-deny) → write mode re-checked at decision time → hash match (`agent/guard.js::assertWriteAllowed`, sha256 of the exact displayed bytes into `audit_log.confirmed_hash`) → the shared sender's ADR-9 tier-2 scope block, which refuses out-of-scope targets even after an approval (the budget is not spent). UI: write-mode lock in the thread header with a `used/limit` chip, a confirmation card showing the full request head with Approve/Deny, `confirmation-request` SSE event, chat-write-refused/denied/approved/sent/failed audit actions. The Markdown renderer closes the exfiltration channels outright: remote images/svg/math/iframes/forms are removed and link targets stripped (visible text stays).
- *Done when:* ✅ verified 2026-11-11 — `tests/adversarial/injection.test.js` proves a scripted (LLM-free) agent obeying a poisoned page is still blocked: out-of-scope refused even with a fooled user's approval, denial sends nothing, every write action audited with the confirmed hash. `docs/demos/m11-write-verify.mjs` passes all four parts against the live engine + real UI in the pinned Chromium: (A) approved write flies with hash match, (B) out-of-scope refused after approval, (C) the markdown-exfiltration probe renders zero fetchable elements through the real Markdown component and the beacon server receives nothing, (D) the confirmation card renders the exact bytes and the Deny path settles audited and silent. **Gate C ✅ PASS 2026-11-11** (see `docs/adr/adr-007-engine-side-guardrails.md`).

## 7. Threat Model and Guardrails

The v4 table remains the historical baseline: XSS vs UI, prompt injection,
chat-UI exfiltration, scope escape with ADR-9, ReDoS/RE2, decompression bombs,
CA key hygiene, CDP abuse, cloud-LLM redaction, agent budgets, and browser
updates. In the current product the live AI boundary is MCP: untrusted target
data remains untrusted, tool-initiated traffic is hard-blocked outside scope,
sends are audited, and code-mode budgets are enforced in the parent process.
The known code-mode limitation is explicit in ADR-26: `node:vm` is not a
security boundary and Node's permission model does not cover raw network
access.

## 8. Testing and Lab

Current test strategy:

- **Unit:** parser (corpus + fast-check), certificate generation, RE2 rule
  engine, two-tier scope matcher, cookie matching, HAR import, and decoders.
- **Integration:** plaintext and TLS MITM forwarding, HTTP/2 bridging and
  translation, WebSocket frame history, redirect hops, shared-sender scope
  blocks, and CDP against local pages.
- **MCP:** every registered tool has an end-to-end case; the all-tools suite
  also guards the expected tool list and the documentation table. Code mode
  covers sandbox restrictions, every budget, mirror parity, and refusal paths.
- **Storage:** migrations, blobs, FTS, project snapshots, WAL-safe restore,
  compaction, retention pruning, and blob GC.
- **Fuzzing:** jazzer.js on the parser in CI (200k+ runs/session clean so far).
- **Labs:** Juice Shop and DVWA with re-runnable demo scripts in
  `docs/demos/`.
- **Performance budget:** p95 added latency < 20 ms loopback; 200 concurrent
  connections; < 500 MB RAM with 10k flows.

**Current inventory (2026-12-25): 788 tests across 80 files** (77 engine-side
plus 3 UI). The repository also enforces the module-barrel and 400-line source
limits.

| Area | Files | Covers |
| --- | --- | --- |
| HTTP core | `parser.test.js`, `proxy.test.js`, `proxy-tls.test.js`, `tls.test.js`, `rules-framing.test.js`, `target-resolution.test.js`, `failure-cause.test.js` | malformed corpus round-trips, byte-exact forwarding, TLS MITM, safe chunked reframing, explicit scheme+port targets, typed failure causes |
| HTTP/2 and WebSocket | `h2.test.js`, `h2-stage2.test.js`, `ws-history.test.js` | h2↔h2, h1.1 translation, M&R/intercept/trailers, frame parsing and storage |
| Storage and projects | `store.test.js`, `project.test.js`, `maintenance.test.js`, `har.test.js`, `har-import.test.js`, `project-snapshot-parity.test.js`, `reproducibility.test.js` | migrations, blobs, FTS, snapshots, restore/compact/prune/GC, snapshot parity, reproducible runs, HAR |
| Scope and manipulation | `scope.test.js`, `rules.test.js`, `intercept.test.js`, `repeater.test.js`, `redirect.test.js`, `cookies.test.js`, `repeater-poc.test.js`, `set-path.test.js` | two-tier scope, RE2/ReDoS, intercept lifecycle, redirect chains, per-send jar, MCP→Repeater hand-off, path mutation |
| Tools | `intruder.test.js`, `intruder-macro-refresh.test.js`, `macro.test.js`, `sitemap.test.js`, `comparer.test.js`, `passive.test.js`, `passive-dedupe.test.js`, `oast.test.js`, `export.test.js`, `decoder.test.js`, `poc-template.test.js`, `retest-pack.test.js` | Intruder modes + per-request macro refresh, token extraction, sitemap/compare, passive findings + dedupe, OAST callbacks, byte-exact export, decoders, POC v1 templates, the retest pack |
| API, auth, and browser | `api.test.js`, `api-auth.test.js`, `api-events.test.js`, `api-history-summary.test.js`, `static.test.js`, `render.test.js`, `cdp.test.js`, `correlate.test.js`, `browser-launcher.test.js`, `extension-bridge.test.js`, `kill-switch.test.js`, `hooks.test.js`, `smoke.test.js` | REST/WS contracts, per-run API auth, safe rendering, raw CDP, correlation, observation-only production defaults and the optional nav-block helper, profile cleanup, MV3 bridge, operator kill switch, hooks, packaged smoke |
| Evidence and verdicts | `cases.test.js`, `cases-api.test.js`, `verdict.test.js`, `verdict-oast-dom.test.js`, `audit-chain.test.js`, `secret-boundary.test.js`, `role-profiles.test.js`, `authz.test.js`, `discovery.test.js`, `advanced-tools.test.js`, `bundle-report.test.js` | Case Files engine + REST, verdict rules (response differential, OAST interaction, DOM sink), hash-chained audit, secret boundary, role profiles, authorization matrix, SPA discovery, the offline report bundle |
| Agent chain | `chain-contract.test.js`, `chain-operator.test.js`, `chain-run.test.js` | contract allowlists/budgets, the operator queue/CLI/UI approval surface, run/verify/cancel lifecycle |
| MCP | `mcp.test.js`, `mcp-tools.test.js`, `mcp-all-tools.test.js`, `mcp-stdio.test.js`, `mcp-modes.test.js`, `mcp-cases.test.js`, `mcp-output-contract.test.js`, `code-mode.test.js`, `code-mode-escape.test.js` | shared tool behavior, launch-mode parity, cases/output contracts, complete tool/doc guards, stdio EOF shutdown, code-mode sandbox/escape/budgets |
| UI | `ui/src/lib/repeaterTabs.test.jsx`, `ui/src/tabs/chain-panel.test.jsx`, `ui/src/tabs/ui-scope.test.jsx` | Repeater deep links, the chain approval panel, scope UI behavior |
| Adversarial and eval | `tests/adversarial/injection.test.js`, `tests/eval/harness.test.js` | scripted injection resistance, the held-out eval harness |
| Repository guards | `index-files.test.js`, `line-limit.test.js` | module barrels and source-file size ratchet |

The former Chat/agent test files were removed with those features. The fuzz
corpus remains under `tests/fuzz/corpus/` and is seeded/rebuilt separately.

## 9. Risks

| Risk | Handling |
| --- | --- |
| Late value discovery (proxy ≠ differentiator) | Retired by the v5 reorder and the product cleanup: the clone is the product; MCP is the optional integration surface |
| TLS complexity (cert pinning, HTTP/2, client certs) | HTTP/2 stages 1–2 shipped; no-MITM list retained; client certificates remain out of scope |
| WebSocket or cert-pinning hosts breaking the demo | WS passthrough + no-MITM shipped in M2; TLS failures logged to `conn_event` |
| Over-clever parser loses bytes | Round-trip property tests + jazzer fuzzing in CI; raw stored before parsing |
| better-sqlite3 synchronous — long queries block the loop | WAL, short indexed queries, blob files, batched writes |
| Heavy regex/parsing blocks the loop | RE2 (ADR-11), size caps, `worker_threads` offload when measured |
| Native modules break on Node upgrades | Pin Node LTS via `engines`; prebuilt binaries; `node:sqlite` fallback |
| Flow-to-tab correlation inaccurate | M7 spike + `confidence` column; raw CDP option (ADR-10) |
| QUIC/localhost bypass | `--disable-quic` + `<-loopback>`, verified in M3 |
| Cache/Service Workers dodging the proxy | CDP cache disable; temp profile |
| Scope creep | Out-of-scope list + "Done when" per milestone |
| Schedule slip (part-time) | The core clone and MCP are complete; the remaining menu is intentionally small (themes and extension manager) |
| Chromium flags change between versions | Pin via `@puppeteer/browsers`; re-verify on upgrade; fresh `--user-data-dir` per run |

## 10. Working Conventions

- Git trunk-based, short-lived branches per milestone, small commits; CI runs Biome + `tsc --checkJs` + vitest + parser corpus + jazzer fuzzing.
- Node.js ESM everywhere in the engine: `import` only, never `require`.
- An ADR for every major architectural decision, written when the milestone that implements it completes; the REST API is versioned under `/v1`.
- Every module directory under `engine/` has an `index.js` barrel, and non-test source files under `engine/`, `ui/src/`, and `scripts/` stay under 400 lines.
- Pin library versions (`pnpm-lock.yaml` committed), Node LTS (`engines`), and the Chromium build.
- Never commit the CA, private keys, browser profiles, DB files, or `node_modules`.
- Each milestone ends with a re-runnable demo script against the lab.
- Record the outcome of every gate and decision point (A ✅, B, S1, C) in `docs/adr/`.

## 11. Post-MVP Backlog

**Done:**

- **Cluster Bomb** (2026-11-12) — the Intruder's third attack type: one payload set per position, every combination fired, last position fastest. Migration 010 widens the `mode` CHECK by rebuilding `intruder_job`; `planRequests` grew the `clusterbomb` branch; REST/zod, the UI segmented control and the M9 demo all cover it.
- **WebSocket history in the UI** (2026-11-12) — the passthrough tunnel now reads the frames it forwards (`engine/proxy/ws_history.js`: RFC 6455 fragmentation, client masking, permessage-deflate including context takeover, 1 MiB payload cap with a `note`), stores them (`ws_message` + migration 011 for `size`/`note`), serves them at `GET /v1/flows/:id/ws` (+ `ws_count` on the flow detail, a live `ws_message` bus event) and lists them in the History detail. Reading never rewrites a byte: an unparsable frame costs a message row.

- **Portable bundle** (2026-11-12) — the packaging item, delivered as a self-contained directory + zip instead of a single-binary SEA, which native addons make unreachable without a bundler and per-module loading patches ([ADR-15](./docs/adr/adr-015-portable-bundle-not-sea.md)). `pnpm package` builds the UI, deploys the engine production closure with the hoisted linker, patches in the locally built `re2`, ships its own Node runtime and a launcher, zips it, and then **boots the bundle** to verify the API, the UI shell (with CSP), RE2+SQLite and the sitemap. Supporting feature: `bc serve --ui-dir ui/dist` serves the built UI from the API port (`engine/api/static.js`, traversal-guarded, CSP on the shell).

- **Active scanner** (2026-11-12; removed 2026-11-25) — the first implementation shipped four evidence-based checks behind a confirmed plan and a budget ([ADR-16](./docs/adr/adr-016-active-scanner-evidence-and-confirmation.md)). The scanner UI, routes, tests, and tables were later removed by ADR-23; the read-only **passive checks** remain available as `POST /v1/passive/scan`.

- **OAST** (2026-11-12) — an out-of-band listener with unique payload tokens (`engine/tools/oast/`, migration 013): every callback is recorded even when its token is unknown, the reply is a fixed inert body (never a reflector), bodies/headers are capped, and `BC_OAST_BASE_URL` is the honest knob for docker/remote targets. REST `/v1/oast/*` + an `oast` bus event + an OAST tab; 10 tests and `docs/demos/oast-verify.mjs` (8 checks). Limitations and the rejected alternatives: [ADR-17](./docs/adr/adr-017-oast-listener.md).

- **Browser bridge extension** (2026-11-12) — an unpacked MV3 extension in `browser-extension/`, loaded by our own launcher (`--load-extension` + `--disable-extensions-except`): a MAIN-world hook reports DOM XSS sinks, the ISOLATED bridge forwards them, the service worker batches them to `POST /v1/browser/dom-sinks` (migration 014, linked to the flow found by URL), and the engine URL is injected per API port via `config.json`. Plus "send this page to Repeater" (`/v1/browser/send-to-repeater` → bus → the UI opens Repeater). 13 tests (hook in a VM, worker engine-URL regression) and a live run in the pinned Chromium. Design, MV3 limits and the two bugs found live: [ADR-18](./docs/adr/adr-018-browser-bridge-extension.md).

- **HTTP/2 (stage 1)** (2026-11-13) — `engine/proxy/h2_bridge.js`: the client-facing ALPN offers `h2, http/1.1`, h2 streams are bridged with `node:http2` on both sides (and translated in place for h1.1-only origins), each stream becomes a flow marked `fidelity = reconstructed`, and h1.1 clients keep the byte-exact parser untouched. `tests/h2.test.js` covers h2↔h2, h2→h1.1 translation and an h2 POST body; the live run had a browser load a local h2 origin (JS `fetch()` over h2) while real h2 origins (`www.google.com`, `update.googleapis.com`, `accounts.google.com`) all recorded `HTTP/2 complete`. Stage-1 limits (no M&R/Intercept on h2, one upstream connection per request, no push/trailers) and the two Node findings are in [ADR-19](./docs/adr/adr-019-http2-through-the-mitm.md), which revises [ADR-5](./docs/adr/adr-005-force-http11-in-mvp.md).

- **HTTP/2 (stage 2)** (2026-11-13) — the three stage-1 limits lifted: (1) Match & Replace and Intercept run on the *reconstructed* h1.1-shaped message — the same bytes the flow stores — and the result is parsed back into Node's header objects before dispatch, so the RE2 rule engine and the intercept editor work unchanged and the record keeps the original bytes (ADR-9 scope gate included); (2) upstream h2 sessions are pooled per origin (`engine/proxy/h2_pool.js`, refcounted, GOAWAY-evicted, 10 s idle) so a page load pays one handshake instead of one per subresource — h1.1 origins stay per-request by design; (3) trailers: migration 015 (`flow_trailer`, the `ws_message` pattern), both blocks recorded, response trailers forwarded to the client, request trailers forwarded to h2 origins. The third Node finding (a bodyless client request is auto-ended — no trailer window ever opens) plus the decisions and rejected alternatives are in the stage-2 section of [ADR-19](./docs/adr/adr-019-http2-through-the-mitm.md). 6 integration tests (`tests/h2-stage2.test.js`) and `docs/demos/h2-stage2-verify.mjs` (10/10 PASS).

- **Multi-step autonomous agent** (2026-11-13; removed 2026-11-25) — the task object, journal, lifecycle, budget, REST surface, and Agent tab described by [ADR-20](./docs/adr/adr-020-multi-step-agent.md) shipped, then were removed with the other agent surfaces. The durable idea is now MCP code mode: bounded multi-step work without an unattended daemon.

- **MCP → Repeater hand-off** (2026-11-28) — `save_poc_to_repeater` parks exact request bytes in the project database; the UI claims pending POCs and opens one Repeater tab per request. Parking sends nothing ([ADR-24](./docs/adr/adr-024-mcp-repeater-poc-handoff.md)).
- **MCP → materialize + discovery** (2026-11-29) — `mutate_flow` builds exact mutated bytes without sending them, and nine read-only discovery tools expose scope, audit, OAST, DOM-sink, browser-event, macro, and Intruder state ([ADR-25](./docs/adr/adr-025-mcp-materialize-and-discover.md)).
- **MCP tool coverage** (2026-11-29) — every MCP tool has an end-to-end test; guards fail when a tool is added without a test or omitted from `docs/mcp.md`; the real stdio transport is swept by `docs/demos/mcp-tools-verify.mjs`.
- **MCP code mode** (2026-12-08) — `run_code` + `get_code_api` expose the tool set as a programmable `bc.<tool>(args)` facade in a short-lived child process. Parent-side budgets cover wall clock, sends, tool calls, output, and logs; every facade call uses the real guarded tools ([ADR-26](./docs/adr/adr-026-mcp-code-mode-sandbox.md)).
- **Project storage hardening** (2026-11-29) — WAL-safe snapshot restore, blob GC, database compaction, and retention pruning are available through `bc project`.
- **Repeater redirect chain + cookie jar** (2026-12-10) — each redirect hop is recorded and linked through `parent_flow_id`; the UI shows a hop strip. The opt-in cookie jar seeds from the first request, merges `Set-Cookie` with domain/path/Secure matching, rebuilds the next hop's `Cookie` header, and persists nothing between sends.

**Remaining:** themes and an extension manager. Single-binary SEA stays on the list only as "SEA + sidecar + bundler", with the blockers written down in ADR-15.

## 12. Where We Are (2026-12-29)

- **Product:** the Burp-style clone is complete: HTTP/1.1 + HTTPS MITM, isolated browser/CDP, History/FTS, Scope, Intercept, Match & Replace, Repeater, WS Repeater, Decoder, Intruder, Macros, Sitemap, Comparer, passive checks, HAR import, project snapshots, WebSocket parity (byte-exact passthrough + history, message-level interception, WS rules, the guarded operator-only WS client; ADR-42/43), HTTP/2 stages 1-2, OAST, the MV3 browser bridge, Case Files, SPA discovery, and the authorization matrix. Phase 3 added the accountable-autonomy layer: verdict rules over redacted evidence, POC v1 replay templates, the contract-gated agent chain with operator approval, the retest pack, and the offline evidence bundle (ADR-34-39).
- **AI surface:** MCP only. The server exposes 45 tools (the same list in every launch mode - ADR-34), including `mutate_flow`, `send_request`, `save_poc_to_repeater`, `get_ws_messages`, the Case Files set, the contract-gated chain set, `list_verdict_rules`, SPA discovery, the authorization matrix, and code mode. The built-in Chat, active scanner, and autonomous-agent surfaces were removed on 2026-11-25; their engine-side guards survive in the MCP path.
- **Quality:** 907/907 tests across 94 files; Biome lint, `tsc --noEmit`, and the secret scan are clean.
- **Recent delivery:** **Phase 5 — WebSocket parity** (2026-12-29, ADR-42/43): WS message interception + WS Match & Replace with honest deflate policy (`--ws-no-deflate`), the guarded operator-only WS Repeater (scope pre-socket, freeze-guarded, in-flight cut), `get_ws_messages` MCP evidence read, snapshot v5 with WS evidence columns, and `docs/websocket.md`. Before that, Phase 4.1 (2026-12-28, ADR-40/41): the extension registry with signed bundles and sandboxed read-class invocation.
- **Historical gates:** Gate A **PASS** 2026-10-21, Gate B **PASS** 2026-10-25, S1 **GO** 2026-11-09, Gate C **PASS** 2026-11-11; Phase 2 Gates A-D, Phase 3 Gates 3A-3H, Phase 4.1 Gates 4A-4B, and Phase 5 Gates 5A-5B all **PASS** (2026-12). Gate C remains a historical record of the Chat guardrails; it does not mean the Chat UI still ships.
- **Next:** Phase 5 is complete. Themes remain on the menu (documentation correction only), and the deferred 4.2 contract-bound extensions (run-contract `gateRequest()` + the extension chain step) plus the Phase 3 wrap-up items (elicitation-based approval, the pinned-model benchmark, OS containment, a PDF engine, 100k-flow tuning) are out of scope with trigger conditions recorded in [PLAN.phase3.md](./PLAN.phase3.md) / [PLAN.phase4.md](./PLAN.phase4.md).

### Historical milestone detail

The notes below preserve the implementation history of the milestones and the
product cleanup. They are not a list of current UI features.
- **M5 highlights:** intercept queue (hold/forward/drop/edit, 30s auto-forward), M&R on RE2 with ordering + size caps, scope-gated rules (ADR-9), REST `/v1/rules` + `/v1/intercept`, migration 002, UI Rules/Intercept tabs with byte-exact latin1 editing. Hardening from live testing: client idle-timeout suspended while held (no more 30s race), WS bus listener cleanup, UI WS auto-reconnect, scope regexes migrated to RE2 (ADR-11). **Lab-testing fixes (2026-10-31):** RE2's `.` matches the CR of a CRLF terminator, so a rule like `User-Agent: .*` used to leave bare LFs behind and strict servers answered 400 — the rule engine now restores the head framing, and the intercept editor re-normalizes the head to CRLF on send (the DOM textarea strips `\r`, exactly like the Repeater).
- **M6 highlights:** shared sender with the ADR-9 tier-2 hard block (out-of-scope sends refused + audited, redirects re-checked per hop), flows recorded with `source = repeater`, per-hop `parent_flow_id`, follow-redirects, Decoder (base64/hex/url/html/gzip/JWT) via `POST /v1/decode` — JWT decode hand-rolled, no `jose` needed since M6 only decodes. UI: Repeater tabs (per-tab history, follow-redirects, CRLF head normalization on send — the DOM textarea strips `\r`), Decoder tab, Send to Repeater from History.
- **M7 highlights (2026-10-25):** raw CDP client over Node's global WebSocket — zero new dependencies (ADR-10 written in place of the planned spike). `--remote-debugging-port` on the pinned browser (127.0.0.1-only by Chromium default), tab discovery via `Target.setDiscoverTargets`/`setAutoAttach`, cache disabled per page, flow↔tab correlation by method+host:port+path FIFO with `confidence` (0.9 unique tab, 0.4 ambiguous) recorded in `browser_event` (migration 003 adds `kind`/`url`/`ts_ms`), an optional low-level CDP `Fetch` navigation-block helper (`BlockedByClient`, fail-open) that current production does not arm (ADR-29), `GET /v1/browser/tabs` + `/v1/browser/events`, UI Browser tab + tab/initiator/confidence line in the flow detail. **Current contract:** manually browsed traffic is forwarded, recorded, and flagged; tool traffic is hard-blocked. **Historical Gate B verification (2026-10-25):** `docs/demos/m7-cdp-verify.mjs` recorded Juice Shop 45/45 page flows correlated (100%, all high-confidence), local origin 28/28, and exercised the then-active navigation block. See `docs/adr/gate-b-record.md` (historical evidence and current-state note). **Deferred to post-MVP:** screenshots, DOM snapshots, reconnect/backoff.
- **M9 highlights (2026-10-29):** `engine/tools/intruder/` — `template.js` (§ = 0xA7 latin1, balanced markers, byte-exact render), `payloads.js` (manual/range/file sources, prefix→suffix→encode→hash processors, payload files confined to `data/payloads`), `pool.js` (worker pool + pause gate + rate limiter), `diff.js` (baseline diff, RE2 grep match/extract), `manager.js` (job lifecycle, scope refusal, audit). Migration 004 (`intruder_job`, `intruder_result`), REST `/v1/intruder/*` + `intruder` WS events, UI Intruder tab. The shared sender gained an `AbortSignal`: an aborted request destroys the socket and ends the flow `aborted` — cancel lands in ~60 ms even with a long per-request delay. Rendering re-frames the request (`syncContentLength` in `engine/http/serializer.js`) because a payload changes the body length; without it the origin waits for bytes that never arrive. The grep filter matches the **whole** response (head + body), like Burp — DVWA signals a good login with `Location: index.php` and a bad one with `Location: login.php`, with an empty body either way. Pitchfork zips the sets like Burp: the **longest** set decides the request count and shorter sets are cycled, so one username with a password list tries every password (lab-testing fix 2026-10-31 — the shortest set used to cut the attack short after one request). **Verification:** `docs/demos/m9-intruder-verify.mjs` — pitchfork and sniper both find the correct credential pair against a local origin **and against the real DVWA lab** (`admin`/`password`), 1,000 requests complete with no leaked socket, cancel in 62 ms.
- **Post-Gate-B polish (2026-10-26 → 2026-10-28):** response viewers show control characters explicitly (`ui/src/text.ts`), API errors surface the engine's error details instead of a generic message, `f0f5234` shipped the raw CDP session, `35c147d` shipped persistent Repeater tabs.
- **Lab-testing fixes (2026-10-31):** the full UI was exercised against the real Juice Shop and DVWA labs; four bugs came out of it and are fixed with regression tests — (1) the rule engine ate the CR of a CRLF terminator (RE2's `.` matches `\r`), so a rule like `User-Agent: .*` turned every request into a 400; the head framing is restored now; (2) the Intercept editor sent the DOM's LF-only text, so "Forward edited" broke the request — the head goes out with CRLF again, like the Repeater; (3) the Intruder's pitchfork cut the attack at the *shortest* payload set, so one username with a password list only tried one password — the longest set decides the count and shorter sets are cycled, like Burp; (4) deleting flows while traffic was being recorded crashed the engine (the queued `flow_text` row hit a foreign key on a deleted flow) — the write is skipped and a failed batch write no longer takes the process down.
- **Code structure note (historical):** at the M6/M12 gates the Repeater lived in `engine/pipeline/sender.js` + `POST /v1/repeater/send`, while `engine/tools/repeater.js` was a placeholder. The current tree has real implementations for the shipped modules; the former `agent/` workspace and Chat/agent routes are gone.
- **ADRs written:** ADR-1 through ADR-29 plus ADR-S1 and the gate records. ADR-16/20/21/22/23 are historical or partly superseded by the current MCP-only product; ADR-29 records the current observation-only browser navigation contract.
- **M12 highlights (2026-11-02):** passive checks (`engine/tools/passive/checks.js`, pure + REST `POST /v1/passive/scan` / `GET /v1/passive/findings`, migration 006), request export to curl / Python (`engine/tools/export/`, `POST /v1/export`), observe-only hooks (`engine/pipeline/hooks.js` — webhook + bus `hook` event, ADR-14), MCP server over stdio (`engine/api/mcp_server.js`, `bc mcp`) sharing the repo/sender logic with the REST API (ADR-14), CA install/remove docs (`docs/ca.md`). Perf tuning (worker_threads) deferred until something is measured hot — per the plan's own "once measured" rule.
- **M12 hardening (2026-11-02, after the audit pass):** hooks are **DB-backed** (`hook` table, migration 007) so a restart does not drop them, dispatch happens **after Match & Replace and before the request goes on the wire** (the hook sees the bytes that are actually sent), and each exchange carries an `exchange_id` because the flow row is written by the batch writer and may not exist yet at `on_request` time — request/response events join on it. Hook payloads redact credential headers by default. Passive findings sort by real severity (CASE rank, not a string sort), two cookies with the same name no longer collide on the UNIQUE index (the detail carries a per-cookie index), HSTS/Secure checks are scheme-aware, and one broken flow no longer aborts a whole scan. Export is byte-exact: the body travels base64, duplicate headers stay duplicates, chunked requests are de-framed, `Host`/`Content-Length`/`Transfer-Encoding` are dropped, IPv6 and absolute-form targets survive, and the flow's own scheme decides `http` vs `https` (with `-k` for the MITM cert). The Python exporter uses `requests` normally and `http.client` when a header is duplicated — `requests` folds headers into a dict and would lose the duplicate. MCP `send_request` sends with `source = "agent"` and writes an audit entry.
- **M8 highlights (2026-11-10):** read-only chatbot end-to-end — `agent/loop.js` (SDK-free orchestration over Vercel AI SDK providers: streaming, round cap, `<untrusted_http_data>` wrap, per-question tool-output budget made a hard invariant: results are cut to the remaining bytes with a reserved cut note and loop refusals are uncounted, so `toolOutputBytes ≤ outputBudgetBytes` holds by construction); engine tools `search_history` / `get_response` / `get_sitemap` / `diff_responses` (`engine/chat/tools.js` — summaries only, credential redaction with Set-Cookie keeping cookie names, `max_bytes` clamped to [64, 16384]); chat sessions persisted (migration 008), every tool call audited (`actor = agent`); REST `/v1/chat/*` with SSE streaming; Chat tab UI (threads, day-grouped sessions, markdown with tool chips, flow pinning from History). **Gate: 15/15 (100%) on the original eval set at the 90% threshold** — `docs/demos/m8-chat-eval.mjs` with `z-ai/glm-5.3-flash` on NIM (~9.3k tokens/question, max tool output 13.7 KB ≤ 16 KB budget), plus `docs/demos/m8-smoke.mjs` ALL PASS against the live engine. The first eval run scored 0/15 and exposed two wiring bugs, both fixed: the runner's default DB was the live proxy DB instead of the crawl DB the questions assume (default is now `data/s1-crawl/s1.sqlite`, blob dir derived from the DB path; the fixture moved there when the spike was deleted on 2026-11-12), and ChatManager never passed a tool-output budget (the loop default 32 KB exceeded the eval's 16 KB cap — ChatManager now defaults it to the eval contract). The second run scored 13/15 with **both misses being stale assertions, not wrong answers** — the questions expected the spike's two-tool set, while the model correctly used the purpose-built M8 tools (`get_sitemap` for host/port, `diff_responses` for compare); eval tool expectations now accept any-of groups (`agent/evals/questions.js` + shared `missingTools()` helper). The local-provider eval closed (2026-11-21) on the AMD Lemonade Server already on the dev machine (OpenAI-compatible, `BC_LOCAL_BASE_URL=http://localhost:13305/api/v1`): `Qwen3.5-4B-GGUF` scored **11/15 (73%)** then **10/15 (67%)** on a same-day second run (honest local range 67–73%, 4B sampling variance — run 2 failed a different question mix) — below the 90% gate, but it proves the provider plumbing works end-to-end (real tool calls, tool output held at the 16,384-byte budget, ~12–13k tokens/question; a 4B reasoning model at ~14.6 tok/s on CPU/iGPU). Run-1 misses: 2 genuine search failures (wallet-balance flow, `/api/Feedbacks/1`) and 2 assertion-format borderline (host/port split across table lines, answer factually right without the SPA keyword). `Bonsai-8B-gguf` scores **1/15 (7%)** — it answers without calling tools (most failures are `missing=search_history/get_response`, ~2.3k tokens/question), so it is unusable in the agent loop. glm-5.3-flash on NIM stays the gate model; eval results JSONs live under `data/` (git-ignored). **Eval expansion (2026-11-11):** the set grew 22 → 50 questions (ground truth re-verified against the same crawl; the gate stays the original 15). Expanding it exposed and fixed a real tool gap — `get_response` now returns the request body (credentials POSTed to login forms are half the traffic). `z-ai/glm-5.3-flash` on NIM scores **46/50 (92%)** on the full set (2 genuine budget-exhaustion fails after tool wandering, 2 stale assertions since synced); a new **Cloudflare Workers AI provider** (`--provider cloudflare`, fetch-based — the endpoint rejects AI SDK array-part contents and `tools: []`) scored **34/50 (68%)** with `@cf/openai/gpt-oss-120b`, most extra failures being the endpoint's un-parsed gpt-oss harmony channels - `salvageHarmony()` in the provider now recovers leaked final answers and tool calls (unit-tested against the real leaked samples); **retested 2026-11-21: 14/15 (93%) on the original 15 — GATE PASS** after two more endpoint fixes found by that retest, both unit-tested against its real samples: the provider retries a round once when the endpoint answers 200 with an EMPTY final channel (no content, no markers — nothing to salvage) and throws only after a second consecutive empty final (the eval classifies that as a provider error, not an answer-quality failure), and `salvageHarmony` now also recovers a bare `to=functions NAME` leak with no arguments and no call marker. The one remaining miss is a third artifact: the endpoint truncated the final answer mid-table (candidate follow-up: explicit `max_tokens` / `finish_reason` handling); the 34/50 full-set score has not been re-taken post-fix. glm stays the default model. **Provider + model selection (2026-11-11):** `GET /v1/chat/providers` (per-kind availability), `GET /v1/chat/models?provider=` (catalog per kind), and `PUT /v1/chat/model` `{ provider?, model }` (audited switch, rebuilt instantly) let the chat change provider AND model at runtime without a restart - nim/local/cloudflare all selectable, with a provider+model dropdown pair in the Chat tab (cloudflare was removed from the set on 2026-11-21, ADR-21). Provider scores on the full 50: `deepseek-ai/deepseek-v4.1-flash` **48/50 (96%)** — best so far, at ~12.7k tokens/question (reasoning model); kimi-k2.6 is listed in NIM's catalog but the account cannot invoke it (404 — needs enabling on build.nvidia.com); gpt-oss-20b on NIM hung past 120 s on a trivial call (deployment-side, not code).
- **Post-MVP backlog (started 2026-11-12, quick-wins first):** (1) Cluster Bomb — Intruder attack type #3, migration 010 (CHECK rebuild), REST/zod + UI segmented control + `planRequests` branch, covered by new planning/manager/migration tests and the M9 demo. (2) WebSocket history — `engine/proxy/ws_history.js` + migration 011 + `GET /v1/flows/:id/ws` + `ws_message` bus event + the History detail panel, covered by parser/reader tests, a tunnel integration test, a REST test, and a live check through a real engine (frames read in both directions, no notes) plus the panel verified in the pinned Chromium. (3) Packaging — `pnpm package` portable bundle (ADR-15), verified by booting the artifact and by the packaged UI in Chromium. (4) Active scanner — four evidence-based checks behind a confirmed plan and a budget (ADR-16), with 18 tests, `docs/demos/scanner-verify.mjs` (9/9 PASS) and a live UI run (the scope block refused the first attempt with 403, then 6 findings with evidence). (5) OAST — listener + tokens + orphan callbacks + caps (ADR-17), 10 tests, `docs/demos/oast-verify.mjs` (8/8 PASS) and a live run (a third callback appeared in the OAST tab without a reload, headers and body rendered). (6) Browser bridge extension — DOM sink hooking + send-to-Repeater, loaded by the launcher (ADR-18), 13 tests, and a live run in the pinned Chromium (a real `innerHTML` sink stored with its flow and shown in the Browser tab; send-to-Repeater switched the UI to `/repeater`). (7) HTTP/2 stage 1 — the ALPN pin came off, h2 streams are bridged through `node:http2` on both sides with translation for h1.1 origins, flows are marked `reconstructed`, and the live run had the pinned browser load an h2 origin (its own `fetch()` included) while Google's h2 endpoints recorded `HTTP/2 complete`; h1.1 traffic is untouched. Limits and the two Node findings: ADR-19 (revising ADR-5). (8) HTTP/2 stage 2 — M&R and Intercept on the reconstructed h2 message (the RE2 engine and the intercept editor untouched, records keep the original bytes), upstream session pooling per origin with GOAWAY eviction and 10 s idle, and trailers recorded both ways + forwarded both ways on h2 (migration 015 `flow_trailer`); 6 tests in `tests/h2-stage2.test.js` and `docs/demos/h2-stage2-verify.mjs` 10/10 PASS; the stage-2 decisions and the third Node finding are in ADR-19.
- **MCP → Repeater POC hand-off (2026-11-28):** the MCP server runs in its own process, so it cannot push a tab into the UI's Repeater the way the browser extension does over the in-process bus. A proof-of-concept is therefore parked in the project database (`repeater_poc`, migration 021) and the UI picks it up: `save_poc_to_repeater` (MCP) and `POST /v1/repeater/pocs` (REST) share one engine function (`engine/tools/repeater.js`), the Repeater polls `POST /v1/repeater/pocs/claim` and opens one tab per POC (the claim marks the rows handed-off in one transaction), and parking sends nothing — the operator presses Send. The engine refuses an unroutable request and an out-of-scope target, exactly like `send_request`. Design: [ADR-24](./docs/adr/adr-024-mcp-repeater-poc-handoff.md); tests: `tests/repeater-poc.test.js` + the MCP cases in `tests/mcp.test.js`; a cross-process check (MCP process → API process) confirmed byte-identical hand-off.
- **MCP → materialize + discovery (2026-11-29):** the MCP surface is split in two. `mutate_flow` names a recorded flow and ONE mutation (`set_point` for a query/body/JSON/header value, `set_form` to rebuild a captured form with its real method, action and field names) and returns the exact wire bytes — it opens no connection, records no flow and writes no audit entry, so `send_request` and `save_poc_to_repeater` remain the tools for caller-supplied request bytes; `crawl_target` is the separate bounded same-origin GET path. This revives the engine half of ADR-22 (`engine/tools/probe/`, dead since the Chat panel was removed) instead of letting models hand-encode base64. Nine read-only discovery tools were added on top: `check_scope`, `list_audit_entries`, `list_oast_payloads`, `list_oast_interactions`, `list_dom_sinks`, `list_browser_events`, `list_macros`, `list_intruder_jobs`, `get_intruder_results` — credential values stay out of the listings (macro request bytes and tokens are names-only, an Intruder template is metadata-only). Design: [ADR-25](./docs/adr/adr-025-mcp-materialize-and-discover.md); tests: `tests/mcp-tools.test.js` (10 cases) + the shared tool set in `tests/mcp.test.js`; the MCP server now exposes 25 tools.
- **MCP tool coverage (2026-11-29):** every one of the 25 MCP tools now has a test that calls it end to end (`tests/mcp-all-tools.test.js` — 23 cases, plus a tool-set guard that fails when a tool is added without a test and a docs guard that fails when a tool is missing from `docs/mcp.md`), and the same sweep runs over the real stdio transport against a throw-away local origin (`docs/demos/mcp-tools-verify.mjs`, 26/26 PASS). The live sweep found two defects: the endpoint-context probe hints still pointed at the removed `send_request mode=flow_baseline` shape (they now name `mutate_flow`), and the stdio server never noticed the client hanging up — `StdioServerTransport` does not watch stdin for EOF, so the process exited with Node's "unsettled top-level await" warning and code 13; `runMcpServer` now closes the transport on stdin EOF (`tests/mcp-stdio.test.js` locks the clean exit).
- **MCP code mode (2026-12-08):** `run_code` + `get_code_api` turn the 25-tool set into a programmable facade — the model writes one small JavaScript program that loops, filters and aggregates through a `bc.<tool>(args)` stub instead of paying a JSON-RPC round trip per step. The script runs in a throwaway child process that owns no engine state: a `node:vm` realm created with `codeGeneration: { strings: false }` (eval/`new Function` throw, closing the `(function(){}).constructor` escape) inside a process spawned with `--permission --disallow-code-generation-from-strings --max-old-space-size=256` and an empty env — even an escaped script has no fs, no child processes, no worker threads. Every `bc.*` call is a real `tools/call` answered by a mirror `McpServer` over an in-memory transport (`engine/api/code_mode/mirror.js`), so the shared sender, the ADR-9 scope block and the audit trail apply by construction, and a tool registered later is automatically scriptable and guarded. Budgets (30 s wall clock with a SIGKILL backstop, 20 sends, 500 tool calls, 64 KiB output, 16 KiB logs — CLI-tightenable via `--code-*` flags on `bc mcp`) are arithmetic in the parent; a refused send costs nothing. Each run writes one `mcp-run-code` audit entry (script sha256, budgets, call/send counts). Known gaps, stated honestly: `node:vm` is not a security boundary and the permission model does not cover raw network — the operator-visible script is the confirmation card and the child holds no secrets. Design: [docs/code-mode.md](./docs/code-mode.md); decision: [ADR-26](./docs/adr/adr-026-mcp-code-mode-sandbox.md); tests: `tests/code-mode.test.js` (17 cases); demos: `docs/demos/code-mode-lab-verify.mjs` (behavior against a live lab) and `docs/demos/code-mode-exploit-labs.mjs` (Juice Shop login SQLi → JWT → decoder → authenticated API chain, one `run_code` each) over the real stdio transport.
- **Codebase cleanup (2026-11-29):** dead exports removed (`countIntruderResults`, `deleteIntruderJob`, `PASSIVE_CHECK_IDS`, `MARKER`, `EXPORT_FORMATS` — the last one is now the single source for the REST and MCP export-format enums — `splitMessage`), the `engine/tools/probe/` barrel trimmed to its real public API (`runGetEndpointContext`, `previewOf`, `resolveSendRequest`), stale "chatbot"/"Chat" comments corrected, and the UI typecheck was made fully green. The old Markdown renderer was later removed together with the Chat UI; the relevant safety property now lives in the MCP client boundary and the engine's scope/audit guards.
- **Spike deleted (2026-11-12):** `spikes/s1_chatbot_har/` is gone — M8's eval superseded it. Its crawl fixture moved to `data/s1-crawl/` (git-ignored) and the two collection scripts were ported to `docs/demos/m8-eval-collect.mjs` / `m8-eval-collect-testfire.mjs`, so the eval's database stays reproducible. `docs/demos/m8-chat-eval.mjs` now defaults to `data/s1-crawl/s1.sqlite` and exits with a rebuild hint when it is missing.
- **Next up:** the planned roadmap and the shipped post-MVP items are complete. The remaining menu is themes and an extension manager. **Historical cleanup notes:** The provider retest side-quest closed 2026-11-21 (see the M8 highlights: Cloudflare `gpt-oss-120b` now PASSES the original-15 gate at 93% post-fix; Lemonade `Qwen3.5-4B-GGUF` 67–73% across two runs with plumbing verified, `Bonsai-8B-gguf` 7% and unusable; glm on NIM stays the gate model). **Same day, the cloudflare provider was removed from the architecture** ([ADR-21](./docs/adr/adr-021-remove-cloudflare-provider.md)): quota-bound free tier + perpetual gpt-oss harmony salvage patches outweigh one patched-up model; at that point, the chat ran `nim` + `local` only, and a Playwright pass over the real UI found and fixed the chat model pickers hiding after every model switch (a `{provider}`-wrapper shape mismatch in `ChatTab.tsx`). 2026-11-25 the chat, the active scanner and the autonomous agent were removed from the product ([ADR-23](./docs/adr/adr-023-remove-scanner-and-define-agents.md), superseding ADR-16/ADR-20) — model quality did not justify the surface, and the M11 engine-side guardrails live on as the MCP tool guards. The **MCP server is the AI integration surface** now: ADR-24 POC hand-off, ADR-25 materialize + discovery, the all-tools coverage guards, and 2026-12-08 **code mode** ([ADR-26](./docs/adr/adr-026-mcp-code-mode-sandbox.md)). Project storage was hardened along the way (WAL-safe restore, gc, compaction, retention). Themes and an extension manager are the last items on the section 11 menu.
