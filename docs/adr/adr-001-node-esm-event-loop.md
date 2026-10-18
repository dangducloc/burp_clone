# ADR-1: Node.js ESM + single-process event loop

- Status: Accepted — recorded at M0 completion
- Date: 2026-10-19

## Context

The engine is I/O-heavy (hundreds of concurrent proxy connections, CDP, WebSocket) and must be async from day one — retrofitting async is expensive. Candidates considered: Python 3.12 + asyncio, Go, Rust, Node.js. The project is part-time (10–15 h/week), so development velocity matters more than raw performance; the tool is local and single-user, with a modest performance budget (p95 +20 ms loopback, 200 concurrent connections).

## Decision

Node.js 24 LTS with JavaScript ESM only (`"type": "module"`, `import`, never `require`), single process on the event loop, managed as a pnpm workspace (`engine`, `agent`, `ui`). Hot paths move to `worker_threads` or native addons (napi-rs) only when measured — never speculatively.

Proven during M0: workspace compiles and all gates are green on Node 24.14 (`pnpm test`, `pnpm lint` via Biome, `pnpm typecheck` via `tsc --checkJs`), with `better-sqlite3` native module loading correctly and FTS5 available.

## Consequences

- Fast iteration; one language across engine, agent, and UI tooling; Node-native strengths used directly: `tls` `SNICallback` for per-SNI certs, `node:zlib`, Playwright `connectOverCDP()`, LLM SDKs.
- Single thread means CPU-heavy work blocks the loop — mitigated by separate decisions: RE2 for regex (ADR-11), zlib `maxOutputLength`, body streaming, batched DB writes, `worker_threads` offload when measured.
- Native modules (better-sqlite3, re2) create a Node-upgrade risk: pinned Node LTS via `engines` (>=24), prebuilt binaries, `pnpm.onlyBuiltDependencies` whitelist required by pnpm 10; fall back to `node:sqlite` if it stabilizes.
- pnpm's strict `node_modules` means a package's types must live where the consuming file lives (e.g. `@types/*` at the workspace root for files outside `engine/`).
