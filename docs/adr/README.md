# Architecture Decision Records

**Convention:** ADR files are written **when the milestone that implements the decision completes** â€” not upfront. The decision itself is made before the work starts; the record is written once the decision has survived contact with real code, tests, and the demo. While working, keep a rough one-line decision log, then formalize it into an ADR at milestone end (use [adr-template.md](./adr-template.md)).

Gate and decision-point outcomes (A, S1, B, C) are also recorded here when reached.

## Planned ADR index

| ADR | Decision (one-liner) | Written at |
| --- | --- | --- |
| ADR-1 | Node.js ESM + single-process event loop | âœ… Written at M0 â€” [adr-001](./adr-001-node-esm-event-loop.md) |
| ADR-2 | Hand-written lenient parser on raw sockets | âœ… Written at M1/M2 â€” [adr-002](./adr-002-hand-written-http-parser.md) |
| ADR-8 | JS + JSDoc for engine, TypeScript for UI only | âœ… Written at M0 â€” [adr-008](./adr-008-js-jsdoc-engine-ts-ui.md) |
| ADR-3 | better-sqlite3 + blob files for large bodies | âœ… Written (parallel session) â€” [adr-003](./adr-003-better-sqlite3-blob-files.md) |
| ADR-5 | Force HTTP/1.1 in MVP (ALPN pin) | âœ… Written at M2 â€” [adr-005](./adr-005-force-http11-in-mvp.md) |
| **Gate A** | Trustworthy proxy (byte-exact + TLS) | âœ… **PASS** 2026-10-21 â€” [gate-a-record](./gate-a-record.md) |
| ADR-6 | Stock Chromium + flags + CDP (no fork) | M3 done |
| ADR-9 | Two-tier scope (manual forwarded + flagged; tool/agent hard-blocked) | ✔ Written at M5 — [adr-009](./adr-009-two-tier-scope.md) |
| ADR-4 | Fastify + zod as the single schema source | M4 done |
| ADR-11 | RE2 for all regex on untrusted data | ✔ Written at M5 — [adr-011](./adr-011-re2-untrusted-regex.md) |
| ADR-10 | Raw CDP vs Playwright `connectOverCDP()` | M7 done (after spike) |
| ADR-12 | Dual goal: learning wins over product on conflict | After S1 go/no-go (~week 7) |
| ADR-S1 | S1 spike outcome (go/no-go on the chatbot) | After S1 (~week 7) |
| ADR-7 | Guardrails live in the engine, not in prompts | M11 done (Gate C) |

ADR-6, ADR-10, ADR-12 and ADR-S1 are **Pending** until their files exist in this folder (each written when its milestone completes).
