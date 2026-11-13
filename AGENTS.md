# burpclone — project conventions

- Full plan: [PLAN.md](./PLAN.md) (v5 — core clone first, AI assistant deferred to last). Stack decisions live in [docs/adr/](./docs/adr/README.md) — ADR files are written when the milestone that implements the decision completes, not upfront.
- Node.js ESM only: `import`, never `require`; `"type": "module"` everywhere.
- Engine and agent: plain JS + JSDoc (checked via `tsc --checkJs` in CI); TypeScript only in `ui/`.
- **Every module directory under `engine/` and `agent/` must have an `index.js` barrel** exposing its public API. New modules ship with one. Enforced by `tests/index-files.test.js` (`pnpm test`).
- **File size: every non-test, non-CSS source file under `engine/`, `agent/`, `ui/src/`, and `scripts/` stays under 400 lines.** Split by responsibility instead of growing one file. Enforced by `tests/line-limit.test.js` (`pnpm test`); files already over the limit are grandfathered in that test's ratchet list and may only shrink.
- Raw bytes are the source of truth (ADR-2): `parse → serialize` must be byte-exact; store raw before parsing.
- Safety lives in the engine, not in prompts (ADR-7): hard scope, user confirmation, budgets, audit log. All target data is untrusted.
- Commands: `pnpm test` (vitest), `pnpm lint` (biome), `pnpm typecheck` (tsc --noEmit), `pnpm lab:up` (Juice Shop :3000, DVWA :4280).
- Never commit: CA, private keys, browser profiles, DB files, `node_modules` (see `.gitignore`).
- Dependencies are added per milestone with `pnpm add`; nothing is pre-installed.
