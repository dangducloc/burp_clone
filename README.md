# burpclone

Local-first web pentest tool: HTTP(S) MITM proxy + isolated Chromium browser + AI assistant operating through engine-guarded tools.

Full roadmap and architecture: [PLAN.md](./PLAN.md) (v4).

**Status:** M0 scaffold — structure only, no implementation yet.

## Requirements

- Node.js 24 LTS (pinned via `engines`)
- pnpm 10
- Docker (for the practice labs)

## Quickstart

```bash
pnpm install
pnpm lab:up       # Juice Shop on :3000, DVWA on :4280
pnpm test         # vitest
pnpm lint         # biome
pnpm typecheck    # tsc --checkJs (validates JSDoc types)
```

DVWA needs a one-time DB init: open http://localhost:4280, log in `admin/password`, click *Create/Reset Database*.

## Structure

```
burpclone/
  package.json            workspace root, "type": "module"
  pnpm-workspace.yaml     packages: engine, agent, ui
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

## Conventions

- Node.js ESM only: `import`, never `require`; `"type": "module"` everywhere.
- Engine and agent are plain JS + JSDoc (checked by `tsc --checkJs` in CI); TypeScript is for the UI only (ADR-8).
- Raw bytes are the source of truth: `parse → serialize` must be byte-exact (ADR-2).
- Safety lives in the engine, not in prompts (ADR-7): hard scope, confirmation, budgets, audit log.
- Every module directory under `engine/` and `agent/` has an `index.js` barrel, enforced by `tests/index-files.test.js` (`pnpm test`).
- Major decisions get an ADR in `docs/adr/`, written when the milestone that implements the decision completes (not upfront); gate outcomes (A, S1, B, C) are recorded there too.
- Never commit: CA, private keys, browser profiles, DB files, `node_modules` (see `.gitignore`).
- Dependencies are added per milestone with `pnpm add` — none are pre-installed in this scaffold.

## Roadmap

See [PLAN.md](./PLAN.md) for the full detail. Gates: **A** after M2 (proxy: byte-exact + TLS), **S1 go/no-go** ~week 7 (chatbot value check), **B** after M8 (MVP), **C** after M11 (agent safety).
