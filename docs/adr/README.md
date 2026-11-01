# Architecture Decision Records

**Convention:** ADR files are written **when the milestone that implements the decision completes** — not upfront. The decision itself is made before the work starts; the record is written once the decision has survived contact with real code, tests, and the demo. While working, keep a rough one-line decision log, then formalize it into an ADR at milestone end (use [adr-template.md](./adr-template.md)).

Gate and decision-point outcomes (A, S1, B, C) are also recorded here when reached.

## Status (2026-10-29)

Gate A **PASS** (2026-10-21) and Gate B **PASS** (2026-10-25). ADR-7 and ADR-S1 are the only two still unwritten, and both belong to the optional AI phase — which starts only after M10/M12 and only if the S1 spike says yes.

## Planned ADR index

| ADR | Decision (one-liner) | Written at |
| --- | --- | --- |
| ADR-1 | Node.js ESM + single-process event loop | Done at M0 — [adr-001](./adr-001-node-esm-event-loop.md) |
| ADR-2 | Hand-written lenient parser on raw sockets | Done at M1/M2 — [adr-002](./adr-002-hand-written-http-parser.md) |
| ADR-3 | better-sqlite3 + blob files for large bodies | Done — [adr-003](./adr-003-better-sqlite3-blob-files.md) |
| ADR-4 | Fastify + zod as the single schema source | Done (formalized at Gate B) — [adr-004](./adr-004-fastify-zod.md) |
| ADR-5 | Force HTTP/1.1 in MVP (ALPN pin) | Done at M2 — [adr-005](./adr-005-force-http11-in-mvp.md) |
| ADR-6 | Stock Chromium + flags + CDP (no fork, no system CA) | Done at M3, formalized at Gate B — [adr-006](./adr-006-stock-chromium-flags-cdp.md) |
| **Gate A** | Trustworthy proxy (byte-exact + TLS) | **PASS 2026-10-21** — [gate-a-record](./gate-a-record.md) |
| **Gate B** | Clone usable end-to-end without AI | **PASS 2026-10-25** — [gate-b-record](./gate-b-record.md) |
| ADR-7 | Guardrails live in the engine, not in prompts | Pending — M11 (Gate C) |
| ADR-8 | JS + JSDoc for engine, TypeScript for UI only | Done at M0 — [adr-008](./adr-008-js-jsdoc-engine-ts-ui.md) |
| ADR-9 | Two-tier scope (manual forwarded + flagged; tool/agent hard-blocked) | Done at M5 — [adr-009](./adr-009-two-tier-scope.md) |
| ADR-10 | Raw CDP client instead of Playwright `connectOverCDP()` | Done at M7 (spike replaced by direct decision) — [adr-010](./adr-010-raw-cdp.md) |
| ADR-11 | RE2 for all regex on untrusted data | Done at M5 — [adr-011](./adr-011-re2-untrusted-regex.md) |
| ADR-12 | Dual goal: learning wins over product on conflict | Done (formalized at Gate B) — [adr-012](./adr-012-dual-goal-learning-first.md) |
| ADR-13 | Intruder job/result persistence + worker pool over the shared sender | Done at M9 — [adr-013](./adr-013-intruder-job-persistence-and-pool.md) |
| ADR-S1 | S1 spike outcome (go/no-go on the chatbot) | Pending — start of the AI phase |

Only ADR-7 and ADR-S1 remain pending; both belong to the (optional) AI phase.

## ADRs still to be written for upcoming milestones

These are not decided yet, so no file exists — the row is here to make the gap explicit rather than to imply a decision:

| Milestone | Likely ADR | Status |
| --- | --- | --- |
| M10 Macros/Sitemap/Comparer | Macro storage + token-extraction model | Shipped in M10 (no separate ADR needed — the model followed the plan) |
| M12 MCP/hooks/export | MCP transport + hook execution model → ADR-14 (`adr-014-mcp-observe-only-hooks.md`) | ✅ written |
