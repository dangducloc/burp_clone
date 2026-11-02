# burpclone

Local-first web pentest tool: HTTP(S) MITM proxy + isolated Chromium browser + AI assistant operating through engine-guarded tools.

Full roadmap and architecture: [PLAN.md](./PLAN.md) (v5 — core clone first, AI assistant last).

**Status (2026-11-02):** M0–M7, M9, M10 and M12 shipped. **Gate A PASS** (2026-10-21, trustworthy proxy) and **Gate B PASS** (2026-10-25, clone usable end-to-end without AI). 296 tests green, lint + typecheck clean. Next: the optional S1 chatbot-on-HAR spike decides whether the AI phase starts at all.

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
  spikes/       s1_chatbot_har (throwaway code)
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
| `agent/**` (`guard`, `loop`, `providers/`, `tools_schema`) | — | AI phase (S1/M8/M11) |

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

See [PLAN.md](./PLAN.md) for the full detail. Gates: **A** after M2 (proxy: byte-exact + TLS — PASS 2026-10-21), **B** after M7 (clone usable end-to-end without AI — PASS 2026-10-25), **S1 go/no-go** after M12 (chatbot value check), **C** after M11 (agent safety).

Architecture decisions and their rationale: [docs/adr/](./docs/adr/README.md).
