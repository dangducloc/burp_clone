# Project Plan: Burp Clone + Integrated Browser + Chatbot (v4)

Oct 18, 2026 · @phuong_linh

v4 keeps the architecture of v3 and consolidates 12 changes from the review round: 3 contradiction fixes, 6 technical/safety additions, and 3 strategy/schedule adjustments — including the "is the chatbot worth building" test, pulled up to week ~7. The MVP is re-estimated at ≈ 18 weeks (16–20) at 10–15 hours/week.

## Changes from v3

12 changes, grouped by category. The last column shows the section or milestone affected.

| # | Change | Group | Applies to |
| --- | --- | --- | --- |
| 1 | Two-tier scope (ADR-9): manually browsed traffic is still forwarded but flagged out-of-scope; traffic initiated by the agent, Repeater, or Intruder is hard-blocked when outside scope | Contradiction fix | Principle 11, M3, M5, M11 |
| 2 | M8 is self-sufficient: `get_sitemap` (group-by-host) and `diff_responses` (text diff) ship as lite versions in M8, with full versions in M10 | Contradiction fix | M8, M10 |
| 3 | `flow` gains `state`, `error`, `body_ref`, `in_scope`; new `conn_event` table to log TLS handshake failures | Contradiction fix | Data model, M1, M2 |
| 4 | WebSocket passthrough (byte-for-byte tunnel after Upgrade) and a no-MITM list for cert-pinning hosts, into MVP | Technical/safety | M2 |
| 5 | 1–2 day spike for flow↔tab correlation, a `confidence` column, and weighing raw CDP instead of Playwright (ADR-10) | Technical/safety | M7 |
| 6 | Use RE2 for Match & Replace from the start to prevent ReDoS (ADR-11) | Technical/safety | M5 |
| 7 | zlib gets `maxOutputLength`; bodies stream straight into capped blob files; DB writes batched in transactions | Technical/safety | M1, M2, Data model |
| 8 | Chat UI blocks rendering of remote images/links; redact bodies, DOM, and screenshots when using cloud LLMs; the confirmation screen matches exactly the request to be sent | Technical/safety | M8, M11 |
| 9 | Gate B based on an eval set of 20–30 questions, scored automatically against a fixed HAR | Technical/safety | M8, Testing |
| 10 | HAR import moved from M12 up early as M2b (2–3 days) | Strategy/schedule | M2b |
| 11 | Spike S1: read-only chatbot on real HAR traffic, with a go/no-go at week ~7 | Strategy/schedule | Between Phases 1 and 2 |
| 12 | Re-estimated schedule: MVP 11 → ≈ 18 weeks; CI adds `tsc --checkJs`, parser fuzzing, HAR replay | Strategy/schedule | Roadmap, CI |

## Goals, MVP Criteria, and Scope

**Goal:** a locally-run web pentest tool that captures, edits, replays, and stores HTTP(S) traffic; ships an isolated Chromium browser pre-configured with proxy and CA; and includes an AI assistant that operates only through tools, within engine-enforced safety limits.

**The MVP is done when all five criteria pass:**

1. One command opens the isolated browser; browsing an HTTPS lab shows no certificate warnings; History contains full raw bytes.
2. Intercept, Match & Replace, Repeater, and Decoder all work correctly; malformed requests are sent byte-for-byte intact.
3. The browser supplies context the proxy cannot see (tab, initiator, resource type) and is blocked when navigating outside scope.
4. The read-only chatbot answers History questions correctly (meets the threshold on the eval set, proposed 90%) without stuffing response bodies into context.
5. Every chatbot action is recorded in the audit log.

**Dual goal (ADR-12, needs your confirmation):** the project is both for learning (HTTP, TLS, proxies) and for shipping a product. When the two conflict, learning wins: the hand-written parser and TLS MITM are intentional, not plan errors. Spike S1 (change #11) checks the "product" side early so you know where your investment is going.

| Group | Contents |
| --- | --- |
| MVP | HTTP/HTTPS proxy (HTTP/1.1) with WebSocket passthrough, History + Scope + search, HAR import, Intercept, Match & Replace, Repeater, Decoder, browser launcher + CDP, read-only chatbot |
| Conditional | **Intruder** (Sniper + Pitchfork, minimal version). Not yet committed: M9 is a standalone milestone |
| Post-MVP (planned) | Session/Macros, full Sitemap and Comparer, write-capable chatbot, MCP server, export, HTTP/2, WebSocket history |
| Out of scope | Compatibility with Burp project/extension files, a full active scanner, OAST/Collaborator, mobile cert-pinning bypass, forking Chromium source |

## Core Principles

1. **Engine is decoupled from UI.** The API is the single contract; UI, chatbot, CLI, and MCP are all clients.
2. **Raw bytes are the source of truth.** Parsed objects are views only; `parse → serialize` must reproduce the original bytes exactly.
3. **One pipeline:** `capture → scope → match & replace → intercept → forward → record`. Repeater, Intruder, and the browser all share this path.
4. **Reuse everything:** Intruder = Repeater × N; Sitemap is a view over History; Comparer serves Intruder too.
5. **Event-loop native from the start.** CPU-heavy work moves to `worker_threads` once measured. Exception: safety limits (RE2, zlib `maxOutputLength`, size caps) ship on day one — no waiting for measurements.
6. **Safety lives in the engine, not in prompts:** hard scope, user confirmation, budgets, audit logging.
7. **Everything from the target is untrusted:** against the UI (XSS), against the LLM (prompt injection), and against the proxy itself (oversized responses, broken chunked encoding, decompression bombs).
8. **Tools return summaries, not dumps.** The agent can request details when needed.
9. **The browser is just one traffic source:** isolated profile and CA; never install the CA into the OS trust store; never fork Chromium.
10. **Vertical slices:** each milestone runs end-to-end and has a demo script.
11. **Two-tier scope (ADR-9, replaces "default scope is empty"):** an empty scope by default means no target has been declared yet. In that case, every request initiated by the tool or the agent (Repeater, Intruder, agent) is blocked. Manually browsed traffic is still forwarded, recorded, and flagged `in_scope = false`.
12. **Record major decisions as ADRs** so future-you knows why.
13. **Prove value early:** HAR import and spike S1 run before heavy UI investment.

## Architecture and Stack

Architecture unchanged from v3. Bold rows in the stack table are where v4 changes.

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

| Layer | Choice | Notes |
| --- | --- | --- |
| Engine | Node.js 24 LTS, JavaScript ESM (`"type": "module"`, `import` only) + JSDoc | CI runs `tsc --checkJs` so JSDoc types are actually checked. Hot paths move to `worker_threads` or napi-rs once measured |
| HTTP | Hand-written lenient parser/serializer over raw `net.Socket` | `node:http` (llhttp) and `undici` are too strict — they refuse to send malformed requests; `node:http2` is reserved for post-MVP |
| **TLS** | `node:tls` + `node:crypto` + `@peculiar/x509` | After CONNECT, wrap the raw socket with `tls.TLSSocket({ isServer: true, SNICallback })`. `SNICallback` is async, so cert generation works inline; the SNI cache is locked to prevent duplicate generation when many connections arrive at once. Fallback: `node-forge` |
| **Storage** | `better-sqlite3` (WAL + FTS5) + blob files | Bodies stream straight into blob files (sha256-keyed, capped) — never buffer a whole response in RAM. DB writes are batched in transactions (proposed flush every ~50 ms or 100 flows) to avoid blocking the event loop |
| **Regex** | `re2` (bindings) for Match & Replace and every regex running on target data | Node has no regex timeouts; size caps won't save you from a bad pattern (ADR-11) |
| **Decode** | `node:zlib` with `maxOutputLength` | Prevents decompression bombs; limit is configurable |
| API | Fastify + `@fastify/websocket`, zod → JSON Schema/OpenAPI, `@modelcontextprotocol/sdk` | Versioned under `/v1`. One zod source feeds request validation, OpenAPI docs, and AI tool schemas |
| **Browser** | Chrome for Testing, pinned via `@puppeteer/browsers` + flags + CDP | Raw CDP vs Playwright `connectOverCDP()` is decided in ADR-10 after the M7 spike. Do not use the commercial Chrome build |
| UI | React + Vite + TypeScript, virtualized tables | Runs on localhost. TS for the UI only (ADR-8) |
| **Agent** | Vercel AI SDK (`ai`) behind a `LLMProvider` interface (cloud + local via OpenAI-compatible endpoints) | Tool registry derives AI tool schemas and API schemas from the same zod definitions. Chat UI never renders remote images or links from LLM output |
| **Testing** | vitest, fast-check, supertest, jazzer.js (parser fuzzing), HAR replay; Docker labs (Juice Shop, DVWA, WebGoat) | |
| Tooling | pnpm workspaces, Biome, GitHub Actions | |

**ADRs:** ADR-1 Node.js ESM + single-process event loop; ADR-2 hand-written parser on raw sockets; ADR-3 better-sqlite3 + blob files; ADR-4 Fastify + zod as the single schema source; ADR-5 force HTTP/1.1 in MVP; ADR-6 stock Chromium + flags + CDP; ADR-7 guardrails in the engine; ADR-8 JS + JSDoc for the engine, TypeScript for the UI only; **ADR-9** two-tier scope; **ADR-10** raw CDP vs Playwright (decided after the M7 spike); **ADR-11** RE2 for regex on untrusted data; **ADR-12** dual goal — learning wins over product when they conflict.

```
burpclone/
  package.json            workspace root, "type": "module"
  pnpm-workspace.yaml
  engine/                 @burpclone/engine (JS ESM + JSDoc)
    proxy/      listener, connect, tls (ca.js, certs.js), ws_passthrough, upstream
    http/       parser, model, serializer
    pipeline/   scope, rules (match & replace), intercept, sender
    browser/    launcher, cdp, correlate
    import/     har
    store/      schema.sql, repo, blobs, batch_writer
    tools/      repeater, intruder/, decoder, comparer, passive/
    api/        rest, ws, mcp_server
  agent/        providers/, loop, tools_schema, guard, prompts/, evals/
  ui/           @burpclone/ui (React + Vite + TypeScript)
  spikes/       s1_chatbot_har (throwaway code)
  labs/         docker-compose.yml
  tests/        malformed corpus, golden files, har/, adversarial servers
  docs/         adr/, demos/
```

## Data Model

| Table | Key fields |
| --- | --- |
| `project` | id, name, settings |
| `scope_rule` | kind (include/exclude), host_regex, path_regex, enabled |
| `flow` | id, ts, source (proxy/repeater/intruder/agent/browser/import), scheme, host, port, method, path, **state** (pending/complete/aborted/error), **error**, status, length, duration_ms, **req_raw**, **res_raw** (inline if small), **req_body_ref**, **res_body_ref** (blob sha256 if large), **in_scope**, **fidelity** (raw/reconstructed), tls_info, tags, notes, parent_flow_id |
| `conn_event` | id, ts, host, port, kind (tls_handshake_fail/client_reject/ws_upgrade/passthrough/timeout), detail, flow_id (nullable) |
| `browser_event` | flow_id, tab_id, frame_id, initiator, resource_type, request_id, **confidence** |
| `ws_message` | flow_id, direction, opcode, payload, ts |
| `rule` | target (request/response/header/body), regex, replacement, order, enabled |
| `intruder_job`, `intruder_result` | template_raw, positions, attack_type, payload_sets, config, baseline_flow_id; results: payloads, flow_id, status, length, duration, grep_hits, diff_score |
| `macro` | login/refresh steps, how to extract CSRF/tokens |
| `finding` | title, severity, flow_ids, description, source (manual/passive/agent), status |
| `audit_log` | ts, actor (user/agent), action, params, result_summary, approved_by, confirmed_hash, flow_id |
| `chat_session`, `chat_message` | per project, not per conversation window |

**Data rules:**

- `flow` is append-only: the request row is written as soon as it arrives (`state = pending`); the response is written once, when it completes. After `complete`, `aborted`, or `error`, the flow is immutable. Editing a request creates a new flow via `parent_flow_id`.
- The inline-vs-blob threshold is settled in M1 (proposed 64 KB). Large bodies stream straight into capped blob files, referenced by `*_body_ref`.
- Flows from HAR import are marked `fidelity = reconstructed` because HAR does not preserve raw bytes; byte-exactness is only guaranteed for `raw` flows.
- `conn_event` records both TLS handshake failures and client cert rejections — the errors you will hit most in M2 and M3.
- FTS5 indexes only decoded text, truncated at 256 KB; larger bodies live in blob files.
- Sensitive headers (Authorization, Cookie, tokens) carry a redact flag when sent to cloud LLMs. From v4, bodies, DOM, and screenshots also pass through redaction (see the tools section).

## Engine API and Agent Tools

**Endpoint groups:** `/v1/flows`, `/scope`, `/rules`, `/intercept`, `/repeater`, `/intruder`, `/decoder`, `/browser`, `/findings`, `/import` (HAR), `/agent`, `/audit`, `/conn-events`, plus WebSocket `/events` for live data.

| Tool | Type | Confirmation | Limits |
| --- | --- | --- | --- |
| `search_history` | read | none | Summary list, max N rows |
| `get_request`, `get_response` | read | none | `max_bytes` + `offset`, structure-aware truncation |
| `get_sitemap` | read | none | Per host. M8: lite version (group-by-host). Full version in M10 |
| `diff_responses` | read | none | Returns only the differences. M8: text diff. Full Comparer in M10 |
| `decode` | read | none | |
| `browser_list_tabs` | read | none | |
| `browser_screenshot`, `browser_get_dom` | read | none with local provider; asks confirmation with cloud provider | Truncated DOM, size-capped screenshots, passes through redaction |
| `add_note`, `save_finding`, `list_findings` | write (internal) | none | |
| `send_request` | write | yes (always for POST/PUT/DELETE; GET configurable) | Hard scope, request budget |
| `browser_navigate`, `browser_click`, `browser_eval` | write | `eval` always asks; navigation per scope | Hard scope |
| `run_intruder` (if M9 ships) | write | yes | Returns stats and anomalies |
| `add_rule`, `modify_scope` | write (config) | always asks | |

**Write-tool rule:** tool parameters must appear verbatim in the confirmation screen. The engine computes a hash of the displayed content and matches it exactly against the request actually sent; the hash is stored in `audit_log.confirmed_hash`. There is no path for the agent to send parameters the user has not seen.

**Anti-exfiltration in the chat UI:** the chat panel never renders images, auto-download links, or iframes from LLM output. Markdown is sanitized; URLs are shown as text only.

## Detailed Roadmap

Three quality gates: **Gate A** after M2 (trustworthy proxy: byte-exact + TLS), **Gate B** after M8 (MVP complete), **Gate C** after M11 (agent safety). Plus one decision point: **S1 go/no-go** at week ~7. Do not move to the next phase until the gate passes.

| Milestone | Estimate (weeks) | Gate / decision point |
| --- | --- | --- |
| M0 Foundation | 1 | |
| M1 Proxy + Parser + Raw Storage | 2 | |
| M2 HTTPS MITM + WebSocket passthrough | 2.5 | Gate A |
| M2b HAR import | 0.5 | |
| S1 Chatbot-on-HAR spike | 1 | Go/no-go |
| M3 Browser Launcher | 1 | |
| M4 API + Basic UI | 3 | |
| M5 Intercept + Match & Replace | 1.5 | |
| M6 Repeater + Decoder | 1 | |
| M7 Browser CDP | 2 | |
| M8 Read-only chatbot | 2.5 | Gate B (MVP) |
| **MVP (M0–M8 + M2b + S1)** | **≈ 18 (about 16–20)** | |
| M9 Intruder (conditional) | 2 | |
| M10 Macros + full Sitemap + Comparer | 2 | |
| M11 Write-capable chatbot + guardrails | 2.5 | Gate C |
| M12 MCP, hooks, export, polish | 2.5 | |
| **Full build** | **≈ 27 (about 26–30)** | |

Estimates assume 10–15 hours/week. The lenient parser and TLS MITM alone (M1 + M2) are roughly 45–65 hours if everything goes smoothly.

### Phase 1. Proxy Core

**M0. Foundation (1 week)**

- pnpm workspace root (`"type": "module"`), Biome, vitest, `tsc --checkJs` in CI, scripts (`pnpm lab:up`, `pnpm test`), `labs/docker-compose.yml` (Juice Shop, DVWA).
- `schema.sql` v1 (including `state`, `error`, `body_ref`, `conn_event`); `docs/adr/` set up with the index only — ADR files are written when each milestone completes.
- *Done when:* `pnpm lab:up` and `pnpm test` pass; CI is green.

**M1. HTTP Proxy + Parser + Raw Storage (2 weeks)**

- Lenient HTTP/1.x parser over `net.Socket`: preserves order, casing, and duplicate headers; body handled per Content-Length, chunked, or read-until-close. Do not use `node:http`'s parser.
- Byte-exact serializer; `net.createServer` listener; plaintext HTTP forwarding; keep-alive; timeouts and size limits.
- Write raw bytes to `flow` first, parse second. Requests written immediately with `state = pending`; bodies stream straight into capped blob files; DB writes batched in transactions.
- Once the parser is solid: fuzz it with jazzer.js (~1 day) and fold the cases it finds into the malformed corpus.
- *Done when:* byte-exact round-trip passes on the malformed corpus (duplicate Content-Length, odd line endings, extra whitespace in headers, broken chunked encoding) via fast-check property tests; plain HTTP browsing through the proxy produces flows with full raw data.

**M2. HTTPS MITM + WebSocket Passthrough (2.5 weeks)**

- Root CA via `@peculiar/x509` (tight private-key file permissions), CONNECT handling, wrap sockets with `tls.TLSSocket({ isServer: true, SNICallback })`, per-SNI leaf certs cached with a lock against duplicate generation, `ALPNProtocols: ['http/1.1']`.
- **(New)** WebSocket passthrough: after `Upgrade: websocket`, tunnel raw bytes in both directions (no history yet). No-MITM list (configurable hosts, empty by default) for cert-pinning hosts: CONNECT tunnels untouched.
- **(New)** Every TLS handshake failure and client cert rejection is logged to `conn_event`.
- Chunked, gzip, deflate, br via `node:zlib` with `maxOutputLength`: store raw, decode for viewing; optional upstream proxy; optional verification of the real server's cert.
- *Done when (Gate A):* Juice Shop over HTTPS (CA trusted in the test profile) works even with socket.io, correct SANs, 50 concurrent connections stable, flows carry full raw data, and deliberate TLS failures land in `conn_event`.

**M2b. HAR Import (0.5 weeks, new)**

- Import HAR (exported from Chrome DevTools) as flows with `source = import`, `fidelity = reconstructed`; endpoint `/v1/import`.
- *Done when:* a HAR of a Juice Shop session imports successfully, flows are FTS-searchable, and hold enough data for S1.

**S1. Chatbot-on-HAR Spike (1 week, new, throwaway code)**

- Code lives in `spikes/s1_chatbot_har`: Vercel AI SDK + `search_history` and `get_response` (with `max_bytes`) over the SQLite DB with the imported HAR. No UI needed yet.
- Prepare 15 real questions about the traffic (list endpoints with `id` parameters, explain a JWT, compare two responses) and measure: correct answers, tokens per question, tool calls per question.
- *Go when (proposed thresholds):* roughly 70% correct without dumping bodies, and you can see yourself using it. Record the outcome as an ADR "S1 result".
- *No-go or lukewarm:* consider a pivot (use an existing proxy as the traffic source and keep only the chatbot), or accept the project leaning toward the learning goal per ADR-12.

### Phase 2. Manipulation Tools

**M3. Browser Launcher (1 week)**

- Chrome for Testing pinned and downloaded via `@puppeteer/browsers`, temp profile, compute CA SPKI, flags: `--proxy-server`, `--proxy-bypass-list=<-loopback>`, `--ignore-certificate-errors-spki-list`, `--disable-quic`, background traffic off.
- `bc browser open` command (CLI via `bin` field); profile cleanup on close.
- No scope declaration needed for the demo to work: manually browsed traffic is forwarded and recorded with `in_scope = false` (ADR-9).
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

**M7. Browser CDP (2 weeks)**

- **(New)** 1–2 day spike before committing: correlate flows to tabs by URL + method + timing, store `confidence`, accept a few percent of ambiguity. Use the results to settle ADR-10 (raw CDP vs Playwright `connectOverCDP()`).
- Session manager (connect, reconnect), tab list, `browser_event` storage, screenshots, truncated DOM snapshots, cache disabled.
- Scope enforcement for navigation; CDP binds to localhost only.
- *Done when:* History flows show tab and initiator with `confidence`; the majority of a Juice Shop session's flows correlate with high confidence (proposed ≥ 95%, adjust after the spike); out-of-scope navigation is blocked by the engine; closing the browser cleans the profile.

### Phase 3. Read-Only Chatbot (MVP)

**M8. Read-Only Chatbot (2.5 weeks)**

- `LLMProvider` via Vercel AI SDK: at least one cloud provider and one local (OpenAI-compatible endpoint — Ollama or LM Studio); tool registry derives AI tool schemas from the same zod definitions used by the API; agent loop with a round cap, streaming, per-tool-call display.
- Read tools (tools section), UI context pinning, `<untrusted_http_data>` wrapper, structure-aware truncation, audit log, conversations stored per project. `get_sitemap` and `diff_responses` in lite form.
- **(New)** Redact Authorization/Cookie/tokens in headers, bodies, DOM, and screenshots when using cloud providers. Chat UI never renders remote images or links.
- **(New)** Eval set of 20–30 questions on a fixed HAR, each with automated assertions (which tools were called, whether results contain the correct values). Re-run as regression whenever the model or prompt changes.
- *Done when (Gate B = MVP):* the eval set meets the threshold (proposed 90%, adjust after the first run); no tool output exceeds size limits; every tool call appears in `audit_log`; evals run with the local provider too.

### Phase 4. Expansion

**M9. Intruder (2 weeks, conditional)**

- `§…§` templates; Sniper and Pitchfork; payloads from files, ranges, and manual lists; prefix/suffix/encode/hash processors; concurrency + rate + delay (small worker pool over the shared sender); pause/cancel.
- Baseline diff, grep match/extract, sortable results table, writes to `intruder_result`.
- *Done when:* DVWA brute force finds the correct pair; 1,000 requests run stable with no connection leaks; cancel stops in under ~1 second.
- *If Intruder is dropped:* remove M9, the two intruder tables, and the `run_intruder` tool; no other milestone changes.

**M10. Macros + Full Sitemap + Comparer (2 weeks)**

- Login macros re-run, extract CSRF/tokens, applied to Repeater (and Intruder if present); Sitemap built from flows, replacing M8's lite version; Comparer diffs requests/responses, replacing M8's text diff.
- *Done when:* Repeater works against an app with dynamic CSRF tokens; the sitemap matches History.

### Phase 5. Write-Capable Agent and Polish

**M11. Write-Capable Chatbot + Guardrails (2.5 weeks)**

- Write tools (tools section), confirmation screen showing the exact request about to be sent, hash of the displayed content matched against the actual request, request/tool-round budgets, read-only mode by default, scope enforcement in the engine.
- Injection test suite: lab server returns content instructing the agent to call out-of-scope hosts, send data-modifying requests, or embed markdown images/links to exfiltrate data through the chat UI.
- *Done when (Gate C):* a tricked agent is still blocked by the engine; every write action has a confirmation record in the audit log; the markdown-exfiltration test passes.

**M12. MCP, Hooks, Export, Polish (2.5 weeks, then ongoing)**

- MCP server via `@modelcontextprotocol/sdk` sharing the same tool set, `on_request`/`on_response` hooks, export to curl and Python `requests`.
- HTTP/2 (via built-in `node:http2`), WebSocket history (`ws`), passive checks (missing security headers, cookies missing HttpOnly/Secure, version disclosure), performance tuning (move measured hot regex/body work to `worker_threads`), docs for installing and removing the CA.
- *Done when:* an external MCP client can use the same tool set; a newcomer goes from README to running in ~15 minutes.

## Threat Model and Guardrails

| Threat | Mitigation |
| --- | --- |
| Responses/DOM containing XSS targeting the tool's UI | Render as text or sandboxed iframe, strict CSP, never use `innerHTML` with target data |
| Prompt injection via traffic or DOM | The untrusted wrapper is only one layer; the real defense is hard scope, user confirmation, and write tools that send exactly the parameters shown (hash matching) |
| **Data exfiltration through the chat UI (LLM-generated markdown images/links)** | Never render images, auto-download links, or iframes from LLM output; sanitize markdown; URLs shown as text only; tested at Gate C |
| Agent exceeding scope (requests or browser navigation) | Enforcement inside the sender and the navigate command, in the engine (ADR-9) |
| **ReDoS via Match & Replace rules or target data** | RE2 for every regex on untrusted data, size caps before execution |
| **Decompression bombs** | `maxOutputLength` for zlib (gzip/deflate/br), truncate and flag when exceeded |
| CA private key leak | Tight file permissions, generated per machine, never committed, remove the CA after lab work |
| CDP abuse | Bind to localhost, prefer pipe transport, close when the session ends |
| **Sensitive data sent to cloud LLMs** | Redact Authorization/Cookie/tokens in headers, bodies, DOM, screenshots; screenshots and DOM local-provider-only or confirmation-required by default; a local provider option always exists |
| Agent loops and runaway cost | Round caps, request budgets, timeouts |
| Outdated browser viewing malicious content | Keep the sandbox enabled; warn when the Chromium build is too old |

## Testing and Lab

- **Unit:** parser (malformed corpus + fast-check property tests for byte-exact round-trips), cert generation, rule engine (including ReDoS patterns), two-tier scope matcher.
- **Integration:** proxy against local test servers (plain `net` servers inside vitest), comparing bytes in vs. out (golden tests); CDP against test pages.
- **Real-traffic replay (new):** replay captured HAR/pcap as regression, alongside the malformed corpus.
- **Fuzzing (new):** jazzer.js for the parser after M1; `tsc --checkJs` in CI so JSDoc types are actually checked.
- **Chatbot eval set (new):** 20–30 questions on a fixed HAR with automated assertions; a Gate B condition, re-run when the model or prompt changes.
- **Real labs:** Juice Shop, DVWA, WebGoat per milestone; each milestone has a demo script in `docs/demos/`.
- **Adversarial:** servers returning UI-targeting XSS, agent-targeting prompt injection (including markdown exfiltration), enormous bodies, gzip bombs, broken chunked encoding, slow-hanging connections, redirect loops, WebSocket upgrades.
- **Performance budget (proposed, adjust after measuring):** p95 added latency under 20 ms on loopback with small requests; 200 concurrent connections; under 500 MB RAM with 10k flows.

## Risks

| Risk | Handling |
| --- | --- |
| **Late value discovery:** the hand-written proxy consumes ~40% of MVP effort without being the differentiator | HAR import (M2b) and spike S1 at week ~7 with go/no-go; ADR-12 states when learning wins over product |
| TLS complexity (cert pinning, HTTP/2, client certs) | MVP forces HTTP/1.1; no-MITM list; document the limitations |
| WebSocket or cert-pinning hosts breaking the demo | WebSocket passthrough and no-MITM are in M2; TLS failures logged to `conn_event` |
| Over-clever parser loses bytes | Mandatory round-trip tests (fast-check), jazzer.js fuzzing, store raw before parsing |
| better-sqlite3 is synchronous — long queries block the event loop | WAL, indexed queries kept short, blob files for large bodies, batched writes, write size limits |
| Heavy regex or parsing blocks the event loop | RE2, size caps before execution, stream bodies, move measured hot paths to `worker_threads` or napi-rs |
| Native modules (better-sqlite3, re2) break on Node upgrades | Pin Node LTS via `engines`; rely on prebuilt binaries; fall back to `node:sqlite` when stable |
| Flow-to-tab correlation is inaccurate | Spike at the start of M7, `confidence` column, accept a few percent of ambiguity; consider raw CDP (ADR-10) |
| QUIC or localhost traffic bypassing the proxy | `--disable-quic`, `--proxy-bypass-list=<-loopback>`, verified in M3 |
| Cache and Service Workers keeping requests from reaching the proxy | Disable cache via CDP; use a temp profile |
| Scope creep | Out-of-scope list + "Done when" criteria per milestone |
| Schedule slip (part-time work) | Estimates raised to ≈ 18 weeks for MVP. Cut in order: M10, then M9, then peripheral parts of M12; never cut Gate A or Gate C |
| Chromium flags change between versions | Pin the Chromium build via `@puppeteer/browsers`; re-verify on upgrade |

## Working Conventions and Backlog

- Git trunk-based, short-lived branches per milestone, small commits; CI runs Biome + `tsc --checkJs` + vitest + the parser corpus.
- Node.js ESM everywhere in the engine: `import` only, never `require`; `"type": "module"` at the workspace root.
- An ADR for every major architectural decision, written when the milestone that implements it completes; API versioned under `/v1` with a changelog.
- Pin library versions (`pnpm-lock.yaml` committed), the Node LTS version (`engines` field), and the Chromium build.
- Never commit the CA, private keys, browser profiles, DB files, or `node_modules`.
- Each milestone ends with a re-runnable demo script against the lab.
- Record the outcome of every gate and decision point (A, S1, B, C) in `docs/adr/` so future-you knows what each decision was based on.

**Post-MVP backlog:** full HTTP/2 (`node:http2`), WebSocket fixes, an MV3 extension inside the browser (Send to Repeater, hooking DOM XSS sinks), a lightweight active scanner, OAST, Cluster Bomb, a multi-step autonomous agent, themes and an extension manager, single-binary packaging (Node SEA), full WebSocket history in the UI.

## First Two Weeks

M0 is now 1 week and M1 is 2 weeks, so the first two weeks end in the middle of M1; M2 starts in week 4. A "day" here is one work session, roughly 1.5–2 hours.

**Week 1 (M0 and parser start)**

- Day 1: scaffold pnpm workspace, folder structure, Biome + vitest + `tsc --checkJs`, `docker compose` for Juice Shop and DVWA.
- Day 2: write `schema.sql` (`flow` with `state`/`error`/`body_ref`, `scope_rule`, `audit_log`, `conn_event`) and the `repo` layer (better-sqlite3) with the batch writer.
- Day 3: set up `docs/adr/` index (ADR files are written at the end of each milestone, not upfront).
- Days 4–7: lenient HTTP/1.x parser + serializer over `Buffer`, fast-check round-trip property tests on the malformed corpus.

**Week 2 (finish M1)**

- Days 8–9: `net.createServer` listener, plaintext HTTP forwarding, raw flow storage (bodies stream to blob files).
- Day 10: keep-alive, chunked, timeouts, size limits.
- Day 11: end-to-end byte-exact tests against a local `net` server.
- Days 12–13: fuzz the parser with jazzer.js; fold found cases into the corpus.
- Day 14: M1 demo script; capture a sample HAR from Juice Shop for use in M2b and S1.

**Week 3 onward:** finish M1 if behind, then M2 (CA, CONNECT, `SNICallback`, WebSocket passthrough) toward Gate A.
