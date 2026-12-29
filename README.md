# burpclone

Local-first HTTP(S) pentest workbench: MITM proxy, isolated Chromium browser,
web UI, and an MCP server for external AI clients.

Full architecture and roadmap: [PLAN.md](./PLAN.md). Architecture decisions:
[docs/adr/](./docs/adr/README.md).

**Status (2026-12-24):** the core roadmap is complete and Phase 2 has passed
Gates A–D. **Phase 3 "Accountable Autonomy" is complete** — Stages 0–7 shipped
under Gates 3A–3H: verdict rules, POC v1 replay, the contract-gated agent
chain with operator approval, the retest pack, and the offline evidence
bundle ([PLAN.phase3.md](./PLAN.phase3.md)). The shipped product is the
Burp-style clone plus an MCP integration; the built-in Chat, active scanner,
and autonomous-agent surfaces remain removed. Historical Gates A, B, S1, and
C all passed. The current test inventory is recorded in [PLAN.md](./PLAN.md);
lint and typecheck are clean.

Stage 0 closes the local REST/WS trust boundary and centralizes actual network
budgets/audit/cancellation (ADR-27/28). Stage 1 unifies HTTP completion and
bounded I/O, production hook wiring, browser scope semantics, and decoded-body
views (ADR-29/30). See [PLAN.phase2.md](./PLAN.phase2.md) for Stage 2.

## Requirements

- Node.js 24 LTS (pinned via `engines`)
- pnpm 10
- Docker (for the practice labs)
- Chrome for Testing — downloaded automatically by the launcher; no system
  Chrome installation is required

## Quickstart

```bash
pnpm install
pnpm lab:up       # Juice Shop on :3000, DVWA on :4280
pnpm test         # vitest
pnpm lint         # biome
pnpm typecheck    # tsc --noEmit (validates JSDoc types in engine/)
pnpm fuzz         # jazzer.js coverage-guided fuzzing of the HTTP parser
```

DVWA needs a one-time database initialization: open
<http://localhost:4280>, log in with `admin/password`, then click **Create/Reset
Database**.

## Run it

Both development entry points write to `data/proxy.sqlite` (created on first
run and git-ignored). `start.ps1` reuses an existing engine when both the proxy
and API ports are listening, so it starts only the UI; when both are absent it
starts the full stack. A partial proxy/API listener is rejected as ambiguous.
Use `-OastPort` alongside custom proxy/API ports when running a parallel stack.

```bash
pnpm bc browser open                       # proxy :8080 + isolated Chrome + CDP
pnpm bc browser open http://localhost:3000  # the same, pointed at Juice Shop
pnpm bc serve                              # proxy :8080 + REST/WS API on :8081
pnpm bc serve --ui-dir ui/dist --open-ui   # serve + open the authenticated UI
pnpm bc mcp                                # MCP server over stdio
```

For the development UI (React + Vite on :5175, proxying `/v1` to the API on
:8081):

```bash
pnpm --filter @burpclone/ui dev
```

The UI opens with `bc serve` running. Its **Open Browser** action launches an
isolated browser from the same engine process.

### Local API authentication

Every `/v1` REST and WebSocket request requires the per-run credential. `bc serve`
writes runtime discovery state to `data/runtime/api-<port>.json` (git-ignored;
never print or commit it). Vite and the managed browser extension read this
state automatically; set `BC_API_TOKEN` to override it for a custom Vite setup.

The packaged launcher uses `--open-ui`: a one-time fragment is exchanged for an
`HttpOnly; SameSite=Strict; Path=/v1` session cookie, so response previews,
project downloads, and the event WebSocket need no token in their URLs. Static
UI files stay credential-free, while Host and Origin checks apply throughout.

## Web UI

The current UI has 14 routeable tools:

| Tool | Purpose |
| --- | --- |
| Cases | Durable investigations, evidence timeline, guarded retests, and Markdown export |
| History | Searchable, filterable traffic history with raw/pretty/hex views and WebSocket frame history |
| Scope | Include/exclude rules enforced by the engine |
| Match & Replace | RE2-backed request/response rules with ordering and size caps |
| Intercept | Hold, edit, forward, or drop requests, responses, and WebSocket messages |
| Repeater | Byte-exact manual requests, tabs, redirect chains, macros, and an optional per-send cookie jar |
| WS Repeater | A guarded operator-only WebSocket client: connect, send frames, watch replies |
| Intruder | Sniper, Pitchfork, and Cluster Bomb payload automation |
| Decoder | Base64, hex, URL, HTML entities, gzip, and JWT decoding |
| Browser | CDP tabs, correlation events, DOM sink reports, and page-to-Repeater handoff |
| Macros | Extract and replay dynamic values such as CSRF tokens |
| Sitemap | Full request map derived from recorded traffic |
| Comparer | Byte-aware request/response comparison |
| OAST | Out-of-band payload tokens and recorded callbacks |

There is deliberately **no built-in Chat tab** in the current product. AI
clients integrate through MCP instead.

## Core capabilities

- **HTTP/1.1 MITM proxy** — a lenient hand-written parser over raw sockets;
  `parse → serialize` is byte-exact and raw bytes are stored before parsing.
- **HTTPS interception** — per-SNI leaf certificates, an optional no-MITM
  list, and an isolated CA that is never installed into the OS trust store.
- **WebSocket parity** — byte-exact passthrough and history; message-level
  interception and RE2 rules; a guarded operator-only WS Repeater; frames are
  read in both directions without changing a byte unless a gate says so
  ([docs/websocket.md](./docs/websocket.md)).
- **HTTP/2** — h2 streams are bridged with `node:http2`; each stream becomes a
  flow marked `fidelity = reconstructed`, while HTTP/1.1 keeps the byte-exact
  path.
- **One request pipeline** — capture, scope, rules, intercept, send, and record
  share the same sender and audit path.
- **Two-tier scope** — manually browsed traffic is forwarded and recorded but
  flagged when out of scope; tool-initiated traffic is hard-blocked before a
  connection is opened (ADR-9; browser recording is observation-only per ADR-29).
- **Safe response rendering** — response content is text or a sandboxed frame,
  and the UI shell carries a strict CSP.
- **Passive checks** — read-only checks for missing security headers, unsafe
  cookies, and version disclosure. They never send traffic.
- **Operator kill switch** — `bc control freeze|thaw` (or
  `POST/DELETE /v1/control/freeze`, operator credential only): `network`
  refuses agent/automation sends, `global` refuses every engine send
  (proxy, OAST replies, Intruder included). In-flight work is cut with an
  exact cut list; the freeze persists across engine restarts, and no MCP
  tool can lift it.
- **Tamper-evident audit** — every audit entry is hash-chained (`seq`,
  `prev_hash`, `entry_hash`). `GET /v1/audit/verify` reports the first
  broken entry; `POST /v1/audit/checkpoint` signs the chain head with an
  operator-held Ed25519 key (`BC_AUDIT_KEY_PATH`) and anchors it outside
  the database (`BC_AUDIT_ANCHOR_PATH`). Edits, deletes, truncation and
  recomputation against the last trusted checkpoint are detected.
- **Export and project storage** — curl/Python export plus project snapshot
  save/restore, WAL-safe restore, compaction, retention pruning, and blob GC.

## Repeater redirects and cookie jar

The Repeater can follow redirects and records every hop as its own flow,
linked with `parent_flow_id`. The UI shows the redirect chain as a hop strip.

The cookie jar is **opt-in and per-send**:

- The first request's existing `Cookie` header seeds the jar.
- `Set-Cookie` responses are merged with domain/path/Secure matching.
- The next hop receives the rebuilt `Cookie` header.
- The first hop's bytes are never rewritten.
- Cross-origin redirects strip `Authorization`, `Proxy-Authorization`, and the
  previous request's `Cookie`; same-origin hops preserve them.
- Nothing persists between sends.

This models a login redirect without turning the tool into a persistent
credential store. Macros are resolved once in the send route; the returned
`req_b64` lets the UI show the exact first-hop request without running them a
second time.

## MCP integration

`bc mcp` exposes **45 tools** over stdio:

- 20 read tools for flows, bodies, sitemap entries, WebSocket message
  summaries, scopes, passive findings, audit entries, OAST interactions, DOM
  sinks, browser events, macros, and Intruder jobs/results.
- `mutate_flow` to materialize an exact mutated request without sending it.
- `send_request` to submit caller-supplied raw requests and
  `save_poc_to_repeater` to park them for operator review; `crawl_target`
  performs bounded same-origin GETs and `run_passive_scan` bounded traffic
  analysis.
- Case Files tools (`create_case`, `get_case`, `attach_evidence`,
  `record_retest`, `export_case`) for investigations, evidence, explicit
  retests, and redacted Markdown export.
- Chain tools (`plan_chain`, `run_chain`, `get_chain`, `verify_chain`,
  `cancel_chain`) for contract-gated investigation-to-attack runs with
  operator approval.
- Advanced discovery: `discover_spa`, `get_endpoint_context`, and
  `run_authz_matrix` for explicit, bounded follow-up work.
- `list_verdict_rules` for the verdict catalog and `list_role_profiles` for
  named role profiles: the authorization matrix references roles by name, the
  engine resolves their encrypted credential headers at send time, and values
  never appear in any output.
- `list_extensions`, `get_extension_manifest`, and `invoke_extension` for the
  operator-installed extension registry: agents read what each extension may
  do and run it inside a sandbox whose facade is bounded by the extension's
  manifest (declared tools, read-class methods only, budgets); the registry
  itself has no MCP mutation tool — install and lifecycle are operator
  CLI/REST only.
- `run_code` and `get_code_api` for code mode.

Every send uses the shared engine sender, so scope enforcement, flow recording,
and audit logging are identical to the web UI's behavior.

`bc mcp` adapts to what is running: with a live engine for the same project it
bridges stdio to the engine's Streamable HTTP MCP endpoint (full tool set,
browser-backed discovery, sends), and without one it serves the same tool list
standalone — engine tools then answer a typed `capability-unavailable` error
instead of sending. The engine also hosts the endpoint directly at
`/v1/mcp` behind the local API auth.

Setup, client configuration, the complete tool reference, and troubleshooting:
[docs/mcp.md](./docs/mcp.md).

### Code mode

`run_code` lets an MCP client write one small JavaScript program that loops,
filters, and aggregates through the same tools via a `bc.<tool>(args)` facade.
The script runs in a short-lived child process that owns no database, browser,
or engine state. The parent enforces wall-clock, actual-network-request,
tool-call, output, and log budgets and writes an audit entry for the run.
Crawls and redirect hops consume the same budget as direct sends; timeout also
aborts in-flight engine work and waits for terminal flow state.

Code mode is a risk-reduction and ergonomics feature, not a perfect security
boundary: `node:vm` is not a sandbox boundary, and Node's permission model
does not cover raw network access. The script is therefore visible to the
operator before approval, the child receives no secrets, and every tool call
and send is audited. See [docs/code-mode.md](./docs/code-mode.md) and
[ADR-26](./docs/adr/adr-026-mcp-code-mode-sandbox.md).

## HTTP/2

The MITM offers `h2, http/1.1` to the client and negotiates with the origin.
An h2 stream becomes a flow in History with its request line, decoded headers,
body, and status. HTTP/1.1 traffic keeps the byte-exact path unchanged.

Important properties:

- **h2 flows are `fidelity = reconstructed`.** Byte-exactness is an HTTP/1.1
  property; h2 uses frames and HPACK, so the flow records what a reader needs
  and labels the reconstruction explicitly.
- **An HTTP/1.1-only origin is translated in place**, so the browser does not
  fall back to HTTP/1.1.
- **Match & Replace and Intercept run on the reconstructed HTTP/1.1-shaped
  message**, while the original bytes remain the source of truth.
- **Upstream h2 sessions are pooled per origin**, with GOAWAY eviction and an
  idle timeout.
- **Request and response trailers are recorded and forwarded.**

The design, stage limits, and live verification are recorded in
[ADR-19](./docs/adr/adr-019-http2-through-the-mitm.md).

## Browser bridge extension

The browser opened by the launcher loads one unpacked MV3 extension from
`browser-extension/`. It reports DOM XSS sink assignments and provides
“send this page to Repeater”. The launcher copies the extension to a
per-engine-port directory and injects the engine URL, so no extension setup
is required.

The extension never changes the proxy's traffic path. See
[ADR-18](./docs/adr/adr-018-browser-bridge-extension.md).

## OAST

The OAST listener hands out URLs with unique payload tokens and records
callbacks even when their token is unknown. Its response is a fixed inert
body: it never reflects input, redirects, or executes anything.

```bash
pnpm bc serve --oast-port 8085
BC_OAST_BASE_URL=http://host.docker.internal:8085 pnpm bc serve  # Docker lab -> host
```

The OAST tab manages payloads and callbacks:

```
POST   /v1/oast/payloads
GET    /v1/oast/payloads
GET    /v1/oast/interactions
DELETE /v1/oast/interactions
```

This is an HTTP listener, not a DNS server. See
[ADR-17](./docs/adr/adr-017-oast-listener.md).

## Packaging

```bash
pnpm package                 # build + zip + boot verification
pnpm package --skip-build    # reuse the existing ui/dist
pnpm package --no-zip        # folder only
node scripts/package-smoke-browser.mjs dist/burpclone-<version>-<platform> .tmp/package-smoke-run
```

Output: `dist/burpclone-<version>-<platform>/` plus a zip. The bundle contains
its own Node runtime, the application sources, production dependencies, and
the built UI, which the engine serves with a strict CSP. The verifier boots
the artifact and checks the API, UI shell, RE2, SQLite, and sitemap before the
build succeeds. The optional browser smoke drives packaged Chrome over raw CDP
through History → Repeater response → project save/load.

Measured on win32-x64: about 183 MB on disk and 65 MB zipped. A single-binary
SEA is not used because `better-sqlite3` and `re2` are native addons and a SEA
blob cannot resolve modules from disk. See
[ADR-15](./docs/adr/adr-015-portable-bundle-not-sea.md).

## Project maintenance

```bash
pnpm bc project save -o project.burpclone
pnpm bc project restore project.burpclone
pnpm bc project compact
pnpm bc project gc
pnpm bc project prune
```

Snapshot exports carry a versioned merge manifest. Offline restore preserves the
complete database. Live merge preserves portable evidence with remapped IDs;
scope/rules/hooks import disabled, macro runtime tokens are reset, and Intruder
execution state plus audit history remain session-local (ADR-31).

Project databases, blobs, browser profiles, CA/private keys, and export
scratch files are git-ignored.

## Structure

```text
burpclone/
  package.json              workspace root, "type": "module"
  pnpm-workspace.yaml       packages: engine, ui
  engine/                   @burpclone/engine (JS ESM + JSDoc)
    api/                    REST/WS routes, MCP tools, code mode
    bin/                    bc CLI
    browser/                launcher, CDP, correlation, recorder
    http/                   parser, model, serializer, decoder
    import/                 HAR import
    pipeline/               scope, rules, intercept, redirect, cookies, sender
    project/                snapshot import/export and storage maintenance
    proxy/                  listener, TLS, HTTP/2 bridge, WebSocket history
    render/                 safe response rendering
    store/                  migrations, repository, blobs, batch writer, bus
    tools/                  Repeater, Intruder, macros, OAST, passive, export
  ui/                       @burpclone/ui (React + Vite + TypeScript)
  browser-extension/        unpacked MV3 bridge extension
  labs/                     Juice Shop, DVWA, local TLS origin
  scripts/                  packaging and maintenance scripts
  tests/                    unit, integration, MCP, HTTP/2, and UI tests
  docs/                     ADRs, demos, MCP and code-mode guides
```

## Conventions

- Node.js ESM only: `import`, never `require`; `"type": "module"` everywhere.
- The engine is plain JS + JSDoc, checked by `tsc --checkJs`; TypeScript is
  for the UI only (ADR-8).
- Raw bytes are the source of truth: HTTP/1.1 `parse → serialize` is
  byte-exact (ADR-2).
- Safety lives in the engine, not in prompts or clients: hard scope, budgets,
  audit logging, and guarded shared-send paths (ADR-7, ADR-9).
- Every module directory under `engine/` has an `index.js` barrel, enforced by
  `tests/index-files.test.js`.
- Non-test source files under `engine/`, `ui/src/`, and `scripts/` stay under
  400 lines.
- Major decisions get an ADR in `docs/adr/`, written when the implementing
  milestone completes.
- Never commit the CA, private keys, browser profiles, databases, blobs, or
  `node_modules`.

## Roadmap and remaining backlog

The original roadmap (M0–M12 plus S1/M8/M11) is complete. The post-MVP work
is also largely complete: cluster bomb, WebSocket history, portable packaging,
OAST, browser bridge, HTTP/2 stages 1 and 2, MCP discovery/materialization,
MCP Repeater hand-off, and MCP code mode have shipped. Phase 3 "Accountable
Autonomy" is complete (see [PLAN.phase3.md](./PLAN.phase3.md)).

The extension manager shipped as Phase 4.1 — an operator-gated MCP
extension registry with sandboxed invocation
([PLAN.phase4.md](./PLAN.phase4.md), [docs/extensions.md](./docs/extensions.md));
the remaining menu is themes (documentation correction only). See
[PLAN.md](./PLAN.md#11-post-mvp-backlog) for the detailed history and
[PLAN.md](./PLAN.md#12-where-we-are-2026-12-24) for the current state.
