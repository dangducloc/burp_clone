# Project Plan: Burp Clone + Integrated Browser + Chatbot (v5)

Oct 21, 2026 · @phuong_linh

v5 keeps the architecture, stack, and data model of v4 and makes **one strategic change: the AI assistant moves to the very end of the roadmap.** The Burp clone core (proxy, tools, UI, browser, Intruder, macros, export) ships and polishes first; the chatbot (S1 spike → read-only → write-capable) is built only after the clone is complete. Gates redefined accordingly: **Gate B is now "clone usable end-to-end without AI"**, and Gate C stays with the agent at the end.

## Changes from v4

| # | Change | Applies to |
| --- | --- | --- |
| 1 | **Roadmap reorder: Phase 3 (chatbot) → final phase.** S1 spike moves with it (its go/no-go only matters right before the chatbot is built) | Roadmap, Gates |
| 2 | **Gate B redefined:** was "after M8 (chatbot)", now "after M7 — clone usable end-to-end without AI". MVP success criteria 1–3 stay with Gate B; criteria 4–5 (chatbot) move to Gate C | Gates, Goals |
| 3 | Principle 13 amended: HAR import stays early (✅ done), S1 no longer runs before heavy UI | Principles |
| 4 | Schedule-pressure cut order simplifies: the AI phase is already last — cutting it never touches the clone | Risks |

Progress marks: **M0, M1, M2, M2b are DONE (Gate A PASS, 2026-10-21).**

## 1. Goals and Success Criteria

**Goal:** a locally-run web pentest tool — the Burp clone — that captures, edits, replays, and stores HTTP(S) traffic, with an isolated Chromium browser pre-wired with proxy and CA. An AI assistant is layered on **after** the clone is complete, operating through tools within engine-enforced safety limits.

**Gate B — the clone is done when all core criteria pass:**

1. One command opens the isolated browser; browsing an HTTPS lab shows no certificate warnings; History contains full raw bytes.
2. Intercept, Match & Replace, Repeater, and Decoder all work correctly; malformed requests are sent byte-for-byte intact.
3. The browser supplies context the proxy cannot see (tab, initiator, resource type) and is blocked when navigating outside scope.

**Gate C — the AI assistant (built last) is done when additionally:**

4. The read-only chatbot answers History questions correctly (meets the threshold on the eval set, proposed 90%) without stuffing response bodies into context.
5. Every chatbot action is recorded in the audit log; a tricked agent is still blocked by the engine.

**Dual goal (ADR-12):** the project is both for learning (HTTP, TLS, proxies) and for shipping a product. When the two conflict, learning wins: the hand-written parser and TLS MITM were intentional, not plan errors. With the v5 reorder, the product-first path and the learning path agree until the AI phase — the S1 spike runs right before the chatbot is built and keeps the honest exit ramp.

| Group | Contents |
| --- | --- |
| Core clone (first) | HTTP/HTTPS MITM proxy (HTTP/1.1) with WebSocket passthrough, History + Scope + search, HAR import, Intercept, Match & Replace, Repeater, Decoder, browser launcher + CDP |
| Parity expansion (still before AI) | Intruder (conditional, M9), Session/Macros + full Sitemap + Comparer (M10), MCP server + hooks + export (M12) |
| AI assistant (deferred to last) | S1 spike (go/no-go) → read-only chatbot (M8) → write-capable chatbot + guardrails (M11) |
| Out of scope | Compatibility with Burp project/extension files, a full active scanner, OAST/Collaborator, mobile cert-pinning bypass, forking Chromium source |

## 2. Core Principles

1. **Engine is decoupled from UI.** The API is the single contract; UI, chatbot, CLI, and MCP are all clients.
2. **Raw bytes are the source of truth.** Parsed objects are views only; `parse → serialize` must reproduce the original bytes exactly.
3. **One pipeline:** `capture → scope → match & replace → intercept → forward → record`. Repeater, Intruder, and the browser all share this path.
4. **Reuse everything:** Intruder = Repeater × N; Sitemap is a view over History; Comparer serves Intruder too.
5. **Event-loop native from the start.** CPU-heavy work moves to `worker_threads` once measured. Exception: safety limits (RE2, zlib `maxOutputLength`, size caps) ship on day one.
6. **Safety lives in the engine, not in prompts:** hard scope, user confirmation, budgets, audit logging.
7. **Everything from the target is untrusted:** against the UI (XSS), against the LLM (prompt injection), and against the proxy itself (oversized responses, broken chunked encoding, decompression bombs).
8. **Tools return summaries, not dumps.** The agent can request details when needed.
9. **The browser is just one traffic source:** isolated profile and CA; never install the CA into the OS trust store; never fork Chromium.
10. **Vertical slices:** each milestone runs end-to-end and has a demo script.
11. **Two-tier scope (ADR-9):** manually browsed traffic is always forwarded, recorded, and flagged `in_scope = false`; tool/agent-initiated traffic is hard-blocked when outside scope.
12. **Record major decisions as ADRs** so future-you knows why.
13. **Core before AI:** the clone ships and polishes first; the chatbot is built only after it (v5 reorder). HAR import landed early regardless (✅ M2b) so the AI phase — when it starts — has real data waiting.

## 3. Architecture and Stack

Unchanged from v4 — see the v4 sections preserved below. The stack as shipped so far: Node.js 24 LTS (JS ESM + JSDoc, `tsc --checkJs`), hand-written lenient parser over raw sockets, `node:tls` + `@peculiar/x509` (SNICallback MITM), `better-sqlite3` (migrations + blob files + FTS5), Fastify + zod (`POST /v1/import` live), Chrome for Testing pinned via `@puppeteer/browsers`, Vercel AI SDK reserved for the AI phase, vitest + fast-check + jazzer.js, pnpm workspaces + Biome + GitHub Actions.

```
   Web UI     Chat panel      CLI      external MCP client
     │            │            │             │
     │        Agent layer (LLM provider · tool loop · guard)
     └────────────┴────────────┴─────────────┘
                      │
          Engine API (REST · WebSocket · MCP)
  ┌───────────────────┴─────────────────────────────┐
  │ Pipeline: scope → rules → intercept → sender    │
  │ Proxy: listener · TLS MITM · WS passthrough     │
  │ Browser controller: launcher · CDP              │
  │ Import: HAR                                     │
  │ Tools: repeater · intruder · decoder ·          │
  │        comparer · passive checks                │
  │ Store: SQLite + blob files                      │
  └───────────────────┬─────────────────────────────┘
        proxy :8080 │ │ CDP (localhost only)
     isolated Chromium
```

**ADRs:** ADR-1 Node.js ESM + event loop (✅ recorded); ADR-2 hand-written parser (✅ recorded); ADR-3 better-sqlite3 + blob files (✅ recorded); ADR-4 Fastify + zod single schema source (✅ recorded); ADR-5 force HTTP/1.1 (✅ recorded); ADR-6 stock Chromium + flags + CDP (✅ recorded); ADR-7 guardrails in the engine (record when M11 completes); ADR-8 JS + JSDoc engine / TS UI (✅ recorded); ADR-9 two-tier scope (✅ recorded); ADR-10 raw CDP over Playwright connectOverCDP (✅ recorded); ADR-11 RE2 for untrusted regex (✅ recorded); ADR-12 dual goal, learning first on conflict (✅ recorded); ADR-S1 chatbot go/no-go (start of the AI phase).

## 4. Data Model

Unchanged from v4: `project`, `scope_rule`, `flow` (append-only, `state`/`error`/`*_body_ref`/`in_scope`/`fidelity`), `conn_event`, `browser_event` (+`confidence`), `ws_message`, `rule`, `intruder_job`/`intruder_result`, `macro`, `finding`, `audit_log` (+`confirmed_hash`), `chat_session`/`chat_message`. Data rules: append-only flows via `parent_flow_id`; FTS5 on decoded text ≤ 256 KB with blob files beyond; sensitive headers redact-flagged for cloud LLMs (bodies, DOM, screenshots too from v4).

## 5. Engine API and Agent Tools

Unchanged from v4 (section 6 there): read tools return summaries with `max_bytes`/`offset`; write tools require the confirmation screen with hash-matched parameters (`audit_log.confirmed_hash`); the chat UI never renders remote images/links from LLM output. **Shipped so far:** `POST /v1/import` (HAR). The rest lands with M4's API milestone; AI tool schemas derive from the same zod definitions when the AI phase starts.

## 6. Detailed Roadmap (v5 order)

Gates: **Gate A** after M2 — ✅ **PASS 2026-10-21** · **Gate B** after M7 — ✅ **PASS 2026-10-25 (clone usable end-to-end without AI)** · **Gate C** after M11 (agent safety, final phase).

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
| M9 Intruder (conditional) | 2 | ⬜ | |
| M10 Macros + full Sitemap + Comparer | 2 | ⬜ | |
| M12 MCP, hooks, export, polish | 2.5 | ⬜ | |
| **S1 chatbot-on-HAR spike** | 1 | ⬜ | Go/no-go for the AI phase |
| M8 Read-only chatbot | 2.5 | ⬜ | |
| M11 Write-capable chatbot + guardrails | 2.5 | ⬜ | **Gate C** |

Estimates assume 10–15 hours/week. Remaining: core clone ≈ 3 weeks (M6–M7) + 6.5 weeks (M9/M10/M12) ≈ **9.5 weeks to full clone parity**; the AI phase adds ≈ 6 weeks at the end.

### Phase 1. Proxy Core — ✅ COMPLETE

M0/M1/M2/M2b shipped and verified (Gate A PASS 2026-10-21; see `docs/adr/gate-a-record.md` for criteria, evidence, and the bugs the gate caught). Highlights shipped: lenient byte-exact parser/serializer (fuzz-clean), TLS MITM with per-SNI leaves + full chain + no-MITM list, WebSocket passthrough, 1xx handling, migrations + blob files + FTS5, batched writes, self-loop guard, HAR import + `/v1/import`, hardening from real Gate A browsing.

### Phase 2. Manipulation Tools (next up)

**M3. Browser Launcher (1 week)**

- Chrome for Testing pinned and downloaded via `@puppeteer/browsers` (✅ already proven manually during Gate A), temp profile per run, compute CA SPKI pin, flags: `--proxy-server`, `--proxy-bypass-list=<-loopback>`, `--ignore-certificate-errors-spki-list` (plain RFC 7469 base64 — no `sha256/` prefix, see Gate A record), `--disable-quic`, `--disable-background-networking`, fresh `--user-data-dir` every run.
- `bc browser open` command (CLI via `bin` field); profile cleanup on close.
- *Done when:* one command opens the browser; HTTPS lab shows no warnings; localhost goes through the proxy; no UDP/443 escapes the proxy.

**M4. API + Basic UI (3 weeks)**

- Fastify REST + `@fastify/websocket` `/events`; zod generates validation + OpenAPI docs; UI: virtualized History, raw/pretty/hex viewer, filters (scope, method, status, MIME, `in_scope`) + FTS search, scope editor, Open Browser button, out-of-scope badge.
- Safe response rendering (text or sandboxed iframe), strict CSP on the UI.
- *Done when:* 10k flows scroll smoothly; filtering under ~200 ms; a response containing `<script>` does not execute.

**M5. Intercept + Match & Replace (1.5 weeks)**

- Queues for request and response (Promises as gates); forward/drop/edit; auto-forward on timeout; rule engine on **RE2** (regex, ordering, enable/disable), applied per scope; size caps before regex runs.
- Two-tier scope enforced in the sender: tool-initiated out-of-scope requests are blocked.
- *Done when:* UI edits reach the real server; rules apply in the configured order; intercepting one connection does not stall others; ReDoS-style patterns do not hang the event loop (tested).

**M6. Repeater + Decoder (1 week)**

- Repeater: tabs, per-tab history, shared sender, flows stored with `source = repeater`, optional follow redirects, Send to Repeater from History.
- Decoder: base64/hex (`Buffer`), URL, HTML entities, gzip (`node:zlib`), JWT (`jose`).
- *Done when:* malformed requests are sent intact; JWTs decode correctly; Repeater flows appear in History.

**M7. Browser CDP (2 weeks) — done 2026-10-25**

- ~~1–2 day spike before committing~~ — replaced by a direct ADR-10 decision (raw CDP): the M7 surface is 4 domains, not worth Playwright.
- Session manager (connect), tab list, `browser_event` storage, cache disabled. Shipped: correlation by method+host:port+path FIFO with `confidence`, nav-block via CDP `Fetch` (fails open, only with include rules present), `GET /v1/browser/tabs` + `/v1/browser/events`, UI Browser tab + correlation line in the flow detail.
- Deferred to post-MVP: reconnect, screenshots, truncated DOM snapshots.
- *Done when:* ✅ verified 2026-10-25 by `docs/demos/m7-cdp-verify.mjs` — Juice Shop live 45/45 page flows correlated (100%, all high confidence), local origin 28/28, out-of-scope navigation blocked by the engine before the proxy, profile cleaned on close. See [gate-b-record](./docs/adr/gate-b-record.md).
- **Gate B (clone usable end-to-end without AI): ✅ PASS 2026-10-25** — M3–M7 criteria and evidence in `docs/adr/gate-b-record.md`.

### Phase 3. Clone Parity Expansion

**M9. Intruder (2 weeks, conditional)**

- `§…§` templates; Sniper and Pitchfork; payloads from files, ranges, and manual lists; prefix/suffix/encode/hash processors; concurrency + rate + delay (small worker pool over the shared sender); pause/cancel.
- Baseline diff, grep match/extract, sortable results table, writes to `intruder_result`.
- *Done when:* DVWA brute force finds the correct pair; 1,000 requests run stable with no connection leaks; cancel stops in under ~1 second.
- *If Intruder is dropped:* remove M9, the two intruder tables, and the `run_intruder` tool; no other milestone changes.

**M10. Macros + Full Sitemap + Comparer (2 weeks)**

- Login macros re-run, extract CSRF/tokens, applied to Repeater (and Intruder if present); Sitemap built from flows, replacing M8's lite version; Comparer diffs requests/responses, replacing M8's text diff.
- *Done when:* Repeater works against an app with dynamic CSRF tokens; the sitemap matches History.

**M12. MCP, Hooks, Export, Polish (2.5 weeks, then ongoing)**

- MCP server via `@modelcontextprotocol/sdk` sharing the same tool set (works without the chatbot — external MCP clients get the same tools), `on_request`/`on_response` hooks, export to curl and Python `requests`.
- Passive checks (missing security headers, cookies missing HttpOnly/Secure, version disclosure), performance tuning (move measured hot regex/body work to `worker_threads`), docs for installing and removing the CA.
- *Done when:* an external MCP client can use the same tool set; a newcomer goes from README to running in ~15 minutes.

### Phase 4. AI Assistant (deferred to last)

**S1. Chatbot-on-HAR Spike (1 week, throwaway code)**

- Code lives in `spikes/s1_chatbot_har`: Vercel AI SDK + `search_history` and `get_response` (with `max_bytes`) over a database with an imported HAR. No UI needed yet.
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

## 7. Threat Model and Guardrails

Unchanged from v4 — same table (XSS vs UI, prompt injection, chat-UI exfiltration, scope escape with ADR-9, ReDoS/RE2, decompression bombs, CA key hygiene, CDP abuse, cloud-LLM redaction, agent budgets, browser updates). All AI-phase rows are enforced when Phase 4 starts; the engine-side rows are already live where the corresponding features shipped.

## 8. Testing and Lab

Unchanged from v4, plus current state:

- **Unit:** parser (corpus + fast-check), cert generation, rule engine (ReDoS patterns), two-tier scope matcher, HAR import.
- **Integration:** proxy against local `net` servers (golden byte tests); CDP against test pages.
- **Real-traffic replay:** HAR replay as regression.
- **Fuzzing:** jazzer.js on the parser in CI (200k+ runs/session clean so far).
- **Chatbot eval set:** 20–30 questions on a fixed HAR with automated assertions — a Gate B/C condition when the AI phase starts.
- **Labs:** Juice Shop, DVWA, WebGoat per milestone with demo scripts in `docs/demos/`; adversarial servers for UI-XSS, prompt injection, bombs, slowloris, redirect loops.
- **Performance budget:** p95 added latency < 20 ms loopback; 200 concurrent connections; < 500 MB RAM with 10k flows.

## 9. Risks

| Risk | Handling |
| --- | --- |
| Late value discovery (proxy ≠ differentiator) | Largely retired by the v5 reorder: the clone is the product now; the chatbot is an optional tail with a cheap S1 gate before it |
| TLS complexity (cert pinning, HTTP/2, client certs) | MVP forces HTTP/1.1; no-MITM list; documented |
| WebSocket or cert-pinning hosts breaking the demo | WS passthrough + no-MITM shipped in M2; TLS failures logged to `conn_event` |
| Over-clever parser loses bytes | Round-trip property tests + jazzer fuzzing in CI; raw stored before parsing |
| better-sqlite3 synchronous — long queries block the loop | WAL, short indexed queries, blob files, batched writes |
| Heavy regex/parsing blocks the loop | RE2 (ADR-11), size caps, `worker_threads` offload when measured |
| Native modules break on Node upgrades | Pin Node LTS via `engines`; prebuilt binaries; `node:sqlite` fallback |
| Flow-to-tab correlation inaccurate | M7 spike + `confidence` column; raw CDP option (ADR-10) |
| QUIC/localhost bypass | `--disable-quic` + `<-loopback>`, verified in M3 |
| Cache/Service Workers dodging the proxy | CDP cache disable; temp profile |
| Scope creep | Out-of-scope list + "Done when" per milestone |
| Schedule slip (part-time) | Cut order: M12 extras → M10 → M9; the AI phase is already last, so cutting it never touches the clone. Never cut Gate A (passed) or Gate B |
| Chromium flags change between versions | Pin via `@puppeteer/browsers`; re-verify on upgrade; fresh `--user-data-dir` per run |

## 10. Working Conventions

- Git trunk-based, short-lived branches per milestone, small commits; CI runs Biome + `tsc --checkJs` + vitest + parser corpus + jazzer fuzzing.
- Node.js ESM everywhere in the engine: `import` only, never `require`.
- An ADR for every major architectural decision, written when the milestone that implements it completes; API versioned under `/v1` with a changelog.
- Pin library versions (`pnpm-lock.yaml` committed), Node LTS (`engines`), and the Chromium build.
- Never commit the CA, private keys, browser profiles, DB files, or `node_modules`.
- Each milestone ends with a re-runnable demo script against the lab.
- Record the outcome of every gate and decision point (A ✅, B, S1, C) in `docs/adr/`.

## 11. Post-MVP Backlog

Full HTTP/2 (`node:http2`), WebSocket history in the UI, an MV3 extension inside the browser (Send to Repeater, hooking DOM XSS sinks), a lightweight active scanner, OAST, Cluster Bomb, a multi-step autonomous agent (beyond M11), themes and an extension manager, single-binary packaging (Node SEA).

## 12. Where We Are (2026-10-25)

- **Done:** M0–M2b (Gate A **PASS**), M3 Browser Launcher, M4 API + Basic UI (History/FTS/scope editor/live WS), M5 Intercept + Match & Replace, M6 Repeater + Decoder, M7 Browser CDP. **Gate B PASS 2026-10-25** — the clone is usable end-to-end without AI. 207 tests green; lint + typecheck clean.
- **M5 highlights:** intercept queue (hold/forward/drop/edit, 30s auto-forward), M&R on RE2 with ordering + size caps, scope-gated rules (ADR-9), REST `/v1/rules` + `/v1/intercept`, migration 002, UI Rules/Intercept tabs with byte-exact latin1 editing. Hardening from live testing: client idle-timeout suspended while held (no more 30s race), WS bus listener cleanup, UI WS auto-reconnect, scope regexes migrated to RE2 (ADR-11).
- **M6 highlights:** shared sender with the ADR-9 tier-2 hard block (out-of-scope sends refused + audited, redirects re-checked per hop), flows recorded with `source = repeater`, per-hop `parent_flow_id`, follow-redirects, Decoder (base64/hex/url/html/gzip/JWT) via `POST /v1/decode` — JWT decode hand-rolled, no `jose` needed since M6 only decodes. UI: Repeater tabs (per-tab history, follow-redirects, CRLF head normalization on send — the DOM textarea strips `\r`), Decoder tab, Send to Repeater from History.
- **M7 highlights (2026-10-25):** raw CDP client over Node's global WebSocket — zero new dependencies (ADR-10 written in place of the planned spike). `--remote-debugging-port` on the pinned browser (127.0.0.1-only by Chromium default), tab discovery via `Target.setDiscoverTargets`/`setAutoAttach`, cache disabled per page, flow↔tab correlation by method+host:port+path FIFO with `confidence` (0.9 unique tab, 0.4 ambiguous) recorded in `browser_event` (migration 003 adds `kind`/`url`/`ts_ms`), out-of-scope document navigations blocked via CDP `Fetch` (`BlockedByClient`, fails open, only active when include rules exist — ADR-9 tier 1 untouched), `GET /v1/browser/tabs` + `/v1/browser/events`, UI Browser tab + tab/initiator/confidence line in the flow detail. **Gate B verification:** `docs/demos/m7-cdp-verify.mjs` (re-runnable, headless, built-in origin or any lab URL) — Juice Shop live: 45/45 page flows correlated (100%, all high-confidence), out-of-scope navigation blocked before the proxy; local origin: 28/28. See `docs/adr/gate-b-record.md` (includes the four bugs the live run caught). **Deferred to post-MVP:** screenshots, DOM snapshots, reconnect/backoff.
- **ADRs written:** 1, 2, 3, 4, 5, 6, 8, 9, 10, 11, 12 — every planned ADR except 7 (M11, AI phase) and ADR-S1 (start of the AI phase).
- **Next up:** M9 Intruder (conditional) → M10 Macros + full Sitemap + Comparer → M12 MCP/hooks/export; after that the optional S1 spike decides whether the AI phase starts at all.
