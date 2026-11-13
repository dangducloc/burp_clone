# burpclone

Local-first web pentest tool: HTTP(S) MITM proxy + isolated Chromium browser + AI assistant operating through engine-guarded tools.

Full roadmap and architecture: [PLAN.md](./PLAN.md) (v5 — core clone first, AI assistant last).

**Status (2026-11-12):** the whole roadmap shipped — M0–M7, M9, M10, M12, M8 (read-only chatbot) and M11 (write-capable chatbot + guardrails). **Gate A PASS** (2026-10-21, trustworthy proxy), **Gate B PASS** (2026-10-25, clone usable end-to-end without AI), **S1 spike: GO** (2026-11-09, [ADR-S1](./docs/adr/adr-s1-chatbot-go-no-go.md)), **Gate C PASS** (2026-11-11, a tricked agent is still blocked by the engine). 401 tests green, lint + typecheck clean. The S1 spike is deleted; work has moved to the [post-MVP backlog](./PLAN.md#11-post-mvp-backlog).

## Requirements

- Node.js 24 LTS (pinned via `engines`)
- pnpm 10
- Docker (for the practice labs)
- Chrome for Testing — downloaded automatically by the launcher (no system Chrome needed)

## Quickstart

```bash
pnpm install
pnpm lab:up       # Juice Shop on :3000, DVWA on :4280
pnpm test         # vitest
pnpm lint         # biome
pnpm typecheck    # tsc --noEmit (validates JSDoc types in engine/agent)
pnpm fuzz         # jazzer.js coverage-guided fuzzing of the HTTP parser
```

DVWA needs a one-time DB init: open http://localhost:4280, log in `admin/password`, click *Create/Reset Database*.

## Run it

Two ways to start the engine — both write to `data/proxy.sqlite` (created on first run, gitignored):

```bash
pnpm bc browser open                      # proxy :8080 + isolated Chrome for Testing + CDP
pnpm bc browser open http://localhost:3000 # same, pointed at the Juice Shop
pnpm bc serve                             # proxy :8080 + REST/WS API on :8081 (for the UI)
pnpm bc serve --ui-dir ui/dist            # same, plus the BUILT UI served from :8081
pnpm bc mcp                               # MCP server (stdio) over the same project DB
```

`bc browser open` prints the CA SPKI pin it launched Chrome with; the browser profile lives in a temp dir and is deleted when the window closes.

For the web UI (React + Vite on :5175, proxying `/v1` to the API on :8081):

```bash
pnpm --filter @burpclone/ui dev
```

The UI opens with `bc serve` running; the **Open Browser** button then launches an isolated browser from the same process.

## M12 features

| Feature | How to use it |
| --- | --- |
| Passive checks | `POST /v1/passive/scan` (optional `ids`, else the newest flows) → `GET /v1/passive/findings?severity=high` |
| Export | `POST /v1/export` with `{ flow_id, format: "curl" \| "python" }` — byte-exact: base64 body, duplicate headers kept, chunked bodies de-framed |
| Hooks (observe-only, ADR-14) | `GET/POST /v1/hooks`, `PATCH/DELETE /v1/hooks/:id` — webhooks get a JSON snapshot, credential headers are redacted by default; the config survives a restart |
| MCP server | `pnpm bc mcp` — stdio server with the same tools as the REST API; out-of-scope sends are refused by the engine and audited |

## Post-MVP backlog

Work after the roadmap, in the order the backlog is being taken (PLAN §11):

| Item | State | Where |
| --- | --- | --- |
| **Cluster Bomb** | done (2026-11-12) | Intruder attack type #3 — one payload set per position, every combination fired, last position fastest. UI: Intruder tab → Cluster bomb; API: `POST /v1/intruder/jobs` with `mode: "clusterbomb"` (migration 010 widens the stored vocabulary) |
| **WebSocket history** | done (2026-11-12) | An upgraded flow's frames are read in the passthrough tunnel and listed in the History detail (`GET /v1/flows/:id/ws`); live frames arrive over the `ws_message` event |
| **Packaging** | done (2026-11-12) | `pnpm package` → self-contained bundle + zip (own Node runtime, built UI served by the engine, production deps). Delivered as a portable bundle instead of a single-binary SEA — [ADR-15](./docs/adr/adr-015-portable-bundle-not-sea.md) |
| **Active scanner** | done (2026-11-12) | Four evidence-based checks over a captured request's parameters, behind an explicit plan confirmation and a request budget — [ADR-16](./docs/adr/adr-016-active-scanner-evidence-and-confirmation.md) |
| **OAST** | done (2026-11-12) | An out-of-band listener with unique payload tokens; every callback is recorded, the reply is inert — [ADR-17](./docs/adr/adr-017-oast-listener.md) |
| **Browser bridge (MV3)** | done (2026-11-12) | DOM XSS sink reporting + "send this page to Repeater", injected into the managed browser by the launcher — [ADR-18](./docs/adr/adr-018-browser-bridge-extension.md) |
| **HTTP/2 (stage 1)** | done (2026-11-13) | h2 on both sides of the MITM through `node:http2`, one flow per stream (`fidelity = reconstructed`), h1.1 origins translated, h1.1 clients unchanged — [ADR-19](./docs/adr/adr-019-http2-through-the-mitm.md), which revises [ADR-5](./docs/adr/adr-005-force-http11-in-mvp.md) |

WebSocket history notes: frames are read, never rewritten — a frame the reader
cannot parse costs a message row, not a byte on the wire. Text, binary, close,
ping and pong are stored with their direction; fragmented messages are
reassembled and permessage-deflate payloads are inflated (context takeover
included). A payload is stored up to 1 MiB (`WS_MAX_MESSAGE_BYTES`) and the
message carries a `note` when it was truncated or could not be inflated.
Reading starts at the 101 — the handshake itself is the flow, as always.

## Packaging

```bash
pnpm package                 # build + zip + verify (the script boots the bundle)
pnpm package --skip-build    # reuse the existing ui/dist
pnpm package --no-zip        # folder only
```

Output: `dist/burpclone-<version>-<platform>/` plus a zip — its own Node
runtime, the app sources, the production dependency closure and the built UI,
which the engine serves itself (`bc serve --ui-dir ui/dist`, traversal-guarded,
CSP on the shell). Nothing to install: `burpclone.cmd` (or `./burpclone.sh`)
starts the proxy on :8080 and the API+UI on :8081. The verifier at the end of
the run checks the API, the UI shell, RE2+SQLite (a scope rule) and the
sitemap before declaring success.

Measured on win32-x64: 182.8 MB on disk, 65.2 MB zipped. Why not a
single-binary SEA — `better-sqlite3` and `re2` are native addons, and a SEA
blob has no module resolution from disk: the details, the two rejected
alternatives and the size evidence are in
[ADR-15](./docs/adr/adr-015-portable-bundle-not-sea.md). Consequences worth
knowing: the bundle is platform-specific by construction, `re2` is the
locally compiled build patched in, and Chrome for Testing is not bundled (the
launcher downloads the pinned build on first use).

## Active scanner

History → select a flow → **+ Scan**. The tab previews a plan — the insertion
points it found (query, form/JSON body values, `Referer`), the checks, and the
exact request count — and only then offers **Start scan (N requests,
confirmed)**. The button carries the plan's hash, which is what the engine
checks: a plan that changed between preview and start is refused, and the hash
lands in `audit_log.confirmed_hash` (the M11 pattern, ADR-7).

Four checks, all evidence-based and read-only — no payload writes or modifies
anything, and none of them tries to defeat a filter:

| Check | Sends | Calls it a finding when |
| --- | --- | --- |
| `xss-reflect` | a token with `"'>` | it comes back unescaped (`low` when escaped) |
| `sqli-error` | `'` and `'"` | a database error appears that the baseline did not have |
| `open-redirect` | `https://bcmarker.invalid/bc` | a 3xx `Location` (or `Refresh`) points at the marker host |
| `path-traversal` | dot-dot paths | a known file's content comes back (`root:x:0:0`, `[fonts]`) |

Every probe is an ordinary flow (`source = scanner`), so scope enforcement,
byte-exact storage and search work on scanner traffic with no special cases —
including the hard block: a scan of an out-of-scope target is refused by the
sender even after the user approved the plan. Findings carry the payload, the
point, a short evidence excerpt (never a body dump) and the flow to open.

```
POST /v1/scanner/plan                    # nothing is sent; returns the plan + hash
POST /v1/scanner/scans                   # needs confirm_hash; 409 without it
GET  /v1/scanner/scans[/:id]             # state, progress, finding_count
GET  /v1/scanner/scans/:id/findings      # severity filter, paginated
POST /v1/scanner/scans/:id/cancel
```

Verify it end to end: `node docs/demos/scanner-verify.mjs` (a deliberately
vulnerable local origin, every check class found). The demo can also point at
a lab (`node docs/demos/scanner-verify.mjs http://localhost:3000`) and reports
what it found without asserting.

## HTTP/2

The MITM offers `h2, http/1.1` to the client and negotiates the same choice
with the origin. An h2 stream becomes a flow in History like any other — one
row per request, with the request line, the decoded headers, the body and the
status — and h1.1 traffic keeps the byte-exact path it always had (the ALPN pin
from ADR-5 is gone; see ADR-19).

Two things worth knowing:

- **h2 flows are `fidelity = reconstructed`.** ADR-2's byte-exactness is an
  HTTP/1.1 property: h2 has frames and HPACK, not a byte-exact message. The
  flow stores what a reader needs and says so in the column, instead of
  pretending. The stack is Node's `http2` (a hand-written HPACK decoder is a
  parser project of its own, and a wrong one corrupts every header).
- **An h1.1-only origin is translated in place**, so the browser never has to
  fall back: pseudo-headers become a request line, hop-by-hop headers are
  dropped, `:status` becomes a status line.

Stage 1 does **not** apply Match & Replace or Intercept to h2 traffic (they
rewrite HTTP/1.x bytes), uses one upstream connection per request, and disables
server push. A browser through the proxy gets h2 for h2 origins — verified live
against a local h2 origin (its own `fetch()` over h2) and against real ones
(`www.google.com`, `update.googleapis.com`, `accounts.google.com`).

## Browser bridge (extension)

The browser the launcher opens loads one unpacked MV3 extension
(`browser-extension/`, `--load-extension` + `--disable-extensions-except`, so
nothing else rides along). It does the two things the proxy cannot:

- **DOM XSS sinks.** A MAIN-world hook wraps `innerHTML`/`outerHTML`,
  `insertAdjacentHTML`, `document.write`, indirect `eval` and the
  `setAttribute` shapes that reach script; hits are batched to
  `POST /v1/browser/dom-sinks` and listed in **Project → Browser** next to the
  flow the page most likely belongs to (matched by URL). Values are stored
  capped at 2048 characters with their true length, 200 reports per frame.
  Not hooked, on purpose: a *direct* `eval("…")` call, `new Function(…)`,
  script-element injection and parser-created inline handlers — see
  [browser-extension/README.md](./browser-extension/README.md).
- **Send this page to Repeater.** Right-click → *burpclone: send this page to
  Repeater*, or the popup button: the engine resolves the newest flow the proxy
  recorded for that URL (`POST /v1/browser/send-to-repeater`) and the UI opens
  Repeater with it.

The extension reports to the engine that launched the browser: `bc` copies it
to `data/extension-<api-port>/` and writes `config.json`. Precedence is options
page → that config → `http://127.0.0.1:8081`. Everything is best-effort — with
no engine running the reports queue in the worker and a badge shows the
backlog, and the page behaves exactly as it would without the extension.

## OAST (out-of-band interactions)

Some bugs never show up in the response — blind SSRF, blind command injection,
XXE, out-of-band deserialization. The OAST tab hands out a URL carrying a
unique token; if the target ever fetches that URL, the callback lands in the
tab with its method, path, headers and body.

```bash
pnpm bc serve --oast-port 8085                  # listener on 127.0.0.1:8085
BC_OAST_BASE_URL=http://host.docker.internal:8085 pnpm bc serve   # docker lab -> host
```

The listener answers every callback with the same inert `text/plain` body: it
never reflects, redirects or executes anything, so it cannot be turned into a
reflector or an open redirect by whoever can reach the port. Callbacks whose
token matches nothing are recorded as well and marked **unknown token** — an
unexplained callback is still evidence. Bodies are stored up to 64 KiB (1 MiB
is read, the true length and a truncated flag ride along) and headers are kept
as pairs, so a repeated header keeps both values.

```
POST   /v1/oast/payloads            # -> { token, url } to plant
GET    /v1/oast/payloads            # the generated URLs + the base URL in use
GET    /v1/oast/interactions        # callbacks, filterable by ?token=
DELETE /v1/oast/interactions        # clear callbacks (payloads survive)
```

Two limits worth stating plainly: this is an **HTTP listener, not a DNS
server** (a payload that only triggers a name lookup will not be seen), and on
a local setup only targets that can reach the listener call back. The engine
prints the base URL it hands out — that is the value to change. Details and the
rejected alternatives: [ADR-17](./docs/adr/adr-017-oast-listener.md).

## Chat (M8, read-only)

The Chat tab asks questions about recorded traffic. Read-only tools only
(`search_history`, `get_response`, `get_sitemap`, `diff_responses`), every
tool call audited (`actor = agent`), outputs size-capped and wrapped as
`<untrusted_http_data>`; credential headers are redacted (Set-Cookie keeps
its cookie names). Pin flows from History ("+ Chat") as question context.

| Setting (`.env`, loaded by `bc`) | Meaning |
| --- | --- |
| `BC_LLM_PROVIDER` | `nim` (default), `local`, or `cloudflare` — all OpenAI-compatible; the chat can switch provider+model at runtime (`GET /v1/chat/providers`, `PUT /v1/chat/model`) |
| `NVIDIA_API_KEY` | NIM key (the misspelled `NVDIA_NIM_API_KEY` is tolerated) |
| `BC_NIM_MODEL` | default `z-ai/glm-5.3-flash` (S1's best) |
| `BC_LOCAL_BASE_URL` / `BC_LOCAL_MODEL` | Ollama/LM Studio endpoint + model (e.g. `qwen3:8b`) |
| `CLOUDFLARE_ACCOUNT_ID` + `CLOUDFLARE_API_TOKEN` | Workers AI (`/ai/v1`); `BC_CF_MODEL` default `@cf/openai/gpt-oss-120b` |
| `BC_LLM_TIMEOUT_MS` | default 120000 |

Eval regression (the S1 baseline, gate 90% on the original 15 questions):

```
node docs/demos/m8-chat-eval.mjs                 # nim, original set
node docs/demos/m8-chat-eval.mjs --set full      # all 22 questions
node docs/demos/m8-chat-eval.mjs --provider local --model qwen3:8b
```

Known variance: the same model scores 12–15/15 across runs on NIM, and the
failure mode is the provider — a 5-minute timeout, `ENOTFOUND`, `ECONNRESET` —
not a wrong answer (2026-11-12: 13/15 on two timeouts, 15/15 on the next run,
12/15 on a run where the machine lost DNS to `integrate.api.nvidia.com` mid-set).
The runner now retries a question once when the failure is a *provider* error,
and exits **2 / INCONCLUSIVE** (not 1) when questions were lost that way, so
"re-run" never reads as "the model regressed". Read ADR-S1's note on eval
variance before concluding anything from a single pass.

The default DB is the crawl the questions were written against
(`data/s1-crawl/s1.sqlite`: Juice Shop + DVWA + demo.testfire.net; git-ignored,
rebuildable with `docs/demos/m8-eval-collect*.mjs`). Any `--db` works — the blob
dir is derived from the DB path. Last full run: **15/15 (100%)**,
`z-ai/glm-5.3-flash` on NIM (2026-11-10).

## Structure

```
burpclone/
  package.json            workspace root, "type": "module"
  pnpm-workspace.yaml     packages: engine, agent, ui
  engine/                 @burpclone/engine (JS ESM + JSDoc)
    bin/         bc.js — CLI: serve, browser open
    proxy/       listener, connect, tls (ca.js, certs.js), ws_passthrough, upstream
    http/        parser, model, serializer, decode
    pipeline/    scope, rules (match & replace), intercept, sender (shared sender)
    browser/     launcher, cdp, correlate, recorder
    import/      har
    store/       migrations/, repo, blobs, batch_writer, bus
    tools/       decoder, repeater, intruder/, comparer, passive/, export/
    api/         rest, ws, mcp_server
  agent/        providers/, loop, tools_schema, guard, prompts/, evals/
  ui/           @burpclone/ui (React + Vite + TypeScript)
  labs/         docker-compose.yml, tls-terminator.mjs
  tests/        malformed corpus, golden files, har/, adversarial servers
  docs/         adr/, demos/
```

Not everything in that tree is implemented yet. These files are still empty `export {}` placeholders, kept in place so the module barrels and directory layout are already correct:

| Placeholder | Real implementation today | Planned |
| --- | --- | --- |
| `engine/tools/repeater.js` | `engine/pipeline/sender.js` + `POST /v1/repeater/send` | — (shipped in M6) |
| `engine/api/ws.js` | `GET /v1/events` in `engine/api/rest.js` | — (shipped in M4) |
| `engine/proxy/upstream.js` | inline in `engine/proxy/connect.js` | — |

The S1 spike (`spikes/s1_chatbot_har`) has been deleted: M8's eval
(`docs/demos/m8-chat-eval.mjs`) superseded it, and its crawl fixture now lives
at `data/s1-crawl/` with rebuild scripts in `docs/demos/`.

CA install/remove (only needed for tools outside the pinned browser): [docs/ca.md](./docs/ca.md).

## Conventions

- Node.js ESM only: `import`, never `require`; `"type": "module"` everywhere.
- Engine and agent are plain JS + JSDoc (checked by `tsc --checkJs` in CI); TypeScript is for the UI only (ADR-8).
- Raw bytes are the source of truth: `parse → serialize` must be byte-exact (ADR-2).
- Safety lives in the engine, not in prompts (ADR-7): hard scope, confirmation, budgets, audit log.
- Every module directory under `engine/` and `agent/` has an `index.js` barrel, enforced by `tests/index-files.test.js` (`pnpm test`).
- Major decisions get an ADR in `docs/adr/`, written when the milestone that implements the decision completes (not upfront); gate outcomes (A, S1, B, C) are recorded there too.
- Never commit: CA, private keys, browser profiles, DB files, `node_modules` (see `.gitignore`).
- Dependencies are added per milestone with `pnpm add`.

## Roadmap

See [PLAN.md](./PLAN.md) for the full detail. Gates: **A** after M2 (proxy: byte-exact + TLS — PASS 2026-10-21), **B** after M7 (clone usable end-to-end without AI — PASS 2026-10-25), **S1 go/no-go** after M12 (chatbot value check — GO 2026-11-09, [ADR-S1](./docs/adr/adr-s1-chatbot-go-no-go.md)), **C** after M11 (agent safety).

Architecture decisions and their rationale: [docs/adr/](./docs/adr/README.md).
