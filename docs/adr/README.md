# Architecture Decision Records

**Convention:** ADR files are written **when the milestone that implements the decision completes** — not upfront. The decision itself is made before the work starts; the record is written once the decision has survived contact with real code, tests, and the demo. While working, keep a rough one-line decision log, then formalize it into an ADR at milestone end (use [adr-template.md](./adr-template.md)).

Gate and decision-point outcomes (A, S1, B, C) are also recorded here when reached.

## Status (2026-12-20)

Gate A **PASS** (2026-10-21), Gate B **PASS** (2026-10-25), **S1: GO** (2026-11-09), **Gate C PASS** (2026-11-11). Every planned milestone and ADR has landed — ADR-7 was the last planned-roadmap ADR, written at M11. Post-MVP and Phase 2 work added ADR-15 → ADR-33; Phase 3 Stage 1 added ADR-36 (threat model v2, secret boundary, code-mode containment — updates ADR-26). ADR-29 clarifies current browser navigation scope, ADR-30 records the shared protocol/I/O contract, ADR-31 defines versioned snapshot evidence parity, ADR-32 defines Case Files and evidence lineage, and ADR-33 defines bounded SPA discovery plus explicit authorization replay.

The current product uses the **MCP server as its sole AI integration surface**. The built-in Chat, active scanner, and autonomous-agent surfaces were removed on 2026-11-25. ADR-16 and ADR-20 are therefore superseded; ADR-21 through ADR-23 remain important historical records but describe parts of the former Chat/agent architecture. The engine-side scope, shared-sender, and audit guarantees survive unchanged in MCP.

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
| ADR-7 | Guardrails live in the engine, not in prompts | Done at M11 (Gate C) — [adr-007](./adr-007-engine-side-guardrails.md) |
| ADR-8 | JS + JSDoc for engine, TypeScript for UI only | Done at M0 — [adr-008](./adr-008-js-jsdoc-engine-ts-ui.md) |
| ADR-9 | Two-tier scope (manual forwarded + flagged; tool/agent hard-blocked) | Done at M5 — [adr-009](./adr-009-two-tier-scope.md) |
| ADR-10 | Raw CDP client instead of Playwright `connectOverCDP()` | Done at M7 (spike replaced by direct decision) — [adr-010](./adr-010-raw-cdp.md) |
| ADR-11 | RE2 for all regex on untrusted data | Done at M5 — [adr-011](./adr-011-re2-untrusted-regex.md) |
| ADR-12 | Dual goal: learning wins over product on conflict | Done (formalized at Gate B) — [adr-012](./adr-012-dual-goal-learning-first.md) |
| ADR-13 | Intruder job/result persistence + worker pool over the shared sender | Done at M9 — [adr-013](./adr-013-intruder-job-persistence-and-pool.md) |
| ADR-S1 | S1 spike outcome (go/no-go on the chatbot) | Done — [adr-s1](./adr-s1-chatbot-go-no-go.md) |
| ADR-15 | Packaging: portable bundle instead of single-binary SEA | Done at the backlog item — [adr-015](./adr-015-portable-bundle-not-sea.md) |
| ADR-16 | Active scanner: evidence-based checks + plan confirmation + budget | Superseded by ADR-23 and the later Chat/agent cleanup — [adr-016](./adr-016-active-scanner-evidence-and-confirmation.md) |
| ADR-17 | OAST: an HTTP listener with tokens (no domain, no DNS) | Done at the backlog item — [adr-017](./adr-017-oast-listener.md) |
| ADR-18 | Browser bridge: an unpacked MV3 extension the launcher injects | Done at the backlog item — [adr-018](./adr-018-browser-bridge-extension.md) |
| ADR-19 | HTTP/2 through the MITM (stage 1): Node's stack, reconstructed flows | Done at the backlog item — [adr-019](./adr-019-http2-through-the-mitm.md) — **revises ADR-5** |
| ADR-20 | Multi-step agent: read-only by construction, task as a first-class object | Superseded by ADR-23 and the later Chat/agent cleanup — [adr-020](./adr-020-multi-step-agent.md) |
| ADR-21 | Remove the Cloudflare provider | Done 2026-11-21 — [adr-021](./adr-021-remove-cloudflare-provider.md) |
| ADR-22 | Structured flow probing keeps one chat write tool | Done 2026-11-24 — [adr-022](./adr-022-structured-flow-probing.md) |
| ADR-23 | Remove scanner and autonomous tasks; select agent definitions | Done 2026-11-25; the Chat/agent UI was removed in the same cleanup and MCP became the sole AI surface — [adr-023](./adr-023-remove-scanner-and-define-agents.md) |
| ADR-24 | An MCP POC travels to the Repeater through the project database | Done 2026-11-28 — [adr-024](./adr-024-mcp-repeater-poc-handoff.md) |
| ADR-25 | MCP materializes mutations and reads state — it does not own writes | Done 2026-11-29 — [adr-025](./adr-025-mcp-materialize-and-discover.md) |
| ADR-26 | MCP code mode: a sandboxed `run_code` facade over the same tools | Done 2026-12-08 — [adr-026](./adr-026-mcp-code-mode-sandbox.md) |
| ADR-27 | Local REST/WS requires per-run credentials and browser origin checks | Done at Phase 2 Stage 0 — [adr-027](./adr-027-local-api-trust-boundary.md) |
| ADR-28 | Shared execution context owns network budget, audit, and cancellation | Done at Phase 2 Stage 0 — [adr-028](./adr-028-shared-network-execution-context.md) |
| ADR-29 | Production browser recording forwards and flags navigation; Fetch blocking is helper-only | Done at Phase 2 Stage 1 — [adr-029](./adr-029-browser-navigation-scope.md) |
| ADR-30 | Protocol semantics, bounded I/O, and shared decoded views | Done at Phase 2 Stage 1 — [adr-030](./adr-030-protocol-correctness-and-decoded-views.md) |
| ADR-31 | Versioned snapshots preserve evidence without activating imported behavior | Done at Phase 2 Stage 2.1 — [adr-031](./adr-031-versioned-project-snapshots.md) |
| ADR-32 | Case Files preserve investigations with explicit, guarded retests and redacted exports | Done at Phase 2 Stage 3 — [adr-032](./adr-032-case-files-evidence-graph.md) |
| ADR-33 | Advanced discovery and authorization replay stay bounded and secret-free | Done at Phase 2 Stage 4 — [adr-033](./adr-033-advanced-discovery-and-authorization.md) |
| ADR-36 | Threat model v2, secret boundary, and code-mode containment (updates ADR-26) | Done at Phase 3 Stage 1 — [adr-036](./adr-036-threat-model-secret-boundary-code-mode.md) |
| ADR-37 | Agent posture: interactive OpenCode/Claude Code; Gate 3D go | Done at Phase 3 Stage 3 — [adr-037](./adr-037-agent-posture-gate-3d.md) |
| ADR-34 | Single MCP surface: engine-hosted HTTP + the `bc mcp` stdio bridge | Done at Phase 3 Stage 0.6/4 — [adr-034](./adr-034-single-mcp-surface-and-bridge.md) |
| ADR-38 | Production chain protocol: contract-gated execution with write-ahead intent | Done at Phase 3 Stage 4 — [adr-038](./adr-038-production-chain-protocol.md) |
| ADR-39 | Chain UX, the retest pack, and the offline deliverable | Done at Phase 3 Stages 5–7 — [adr-039](./adr-039-chain-ux-retest-pack-and-deliverable.md) |
| ADR-40 | Extension registry, signed bundles, operator-only mutation gate | Done at Phase 4.1 (Gate 4A) — [adr-040](./adr-040-extension-registry-and-operator-gate.md) |
| ADR-41 | Extension runtime containment; read-class invocation limit | Done at Phase 4.1 (Gate 4B) - [adr-041](./adr-041-extension-runtime-containment.md) |
| ADR-42 | WebSocket tunnel gate, message-level mutation, deflate policy | Done at Phase 5 (Gate 5A) - [adr-042](./adr-042-websocket-gate-mutation-deflate.md) |
| ADR-43 | WS Repeater (operator-only client) and the WS evidence read tool | Done at Phase 5 (Gate 5B) - [adr-043](./adr-043-ws-repeater-ws-evidence-read-tool.md) |

ADR-1 → ADR-33 + ADR-S1 cover the roadmap through Phase 2; ADR-15 onward comes
from post-MVP work. Phase 3 continues the sequence: ADR-34 (single MCP
surface + bridge), ADR-35 (conclusion semantics, rule catalog, POC format),
ADR-36 (threat model v2), ADR-37 (agent posture + Gate 3D), ADR-38 (production
chain protocol) and ADR-39 (Stages 5–7) are written as their stages complete.
Phase 4.1 closes the extension-manager backlog item with ADR-40 (registry,
manifest, operator-only mutation) and ADR-41 (runtime containment, the
read-class limit). Phase 5 adds ADR-42 (WebSocket gate, message mutation,
deflate policy) at Gate 5A and ADR-43 (WS Repeater, WS evidence tool) at
Gate 5B.

## Milestone ADR dispositions

Nothing is pending. For reference, two milestones shipped without a dedicated ADR:

| Milestone | ADR | Disposition |
| --- | --- | --- |
| M10 Macros/Sitemap/Comparer | Macro storage + token-extraction model | Shipped in M10 with no separate ADR — the model followed the plan |
| M12 MCP/hooks/export | MCP transport + hook execution model | → ADR-14 (`adr-014-mcp-observe-only-hooks.md`) ✅ written |
