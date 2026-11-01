# ADR-14: MCP over stdio sharing REST zod schemas; hooks are observe-only

## Status

Accepted (M12, 2026-11-02)

## Context

M12 promises an MCP server (external MCP clients get the same tool set without
the chatbot) and `on_request`/`on_response` hooks. Two execution-model
questions needed settling:

1. Does MCP get its own tool implementations, or the REST ones?
2. May hooks mutate traffic, and what runs them?

## Decision

**MCP: same logic, thin wrappers.** `engine/api/mcp_server.js` registers each
tool with a zod shape in the same style as the REST routes (ADR-4) and calls
the same functions (repo for reads, `sendRaw()` for the one sending tool).
Transport is stdio via `@modelcontextprotocol/sdk`. `send_request` reuses the
shared sender, so the ADR-9 tier-2 scope hard block, flow recording, and audit
trail apply to MCP clients exactly like the UI — an out-of-scope MCP request
is rejected by the engine, not by prompt politeness.

**Hooks: observe-only webhooks, no mutation.** A hook is a user-configured
HTTP POST target that receives a JSON snapshot (metadata + base64 heads, body
optional, everything capped by `maxBytes`). Hooks are fire-and-forget with a
timeout, never block or modify the exchange, and never delay traffic: the
closest analog, the M5 intercept queue, already covers "pause and edit".
Modifying traffic is Match & Replace's job; merging the two models would make
pipeline behaviour ambiguous (does a hook edit count for Content-Length
re-framing? scope re-checks?). Hook dispatch happens inside the flow-writer
callbacks so the hook payload carries the real `flow_id`.

## Consequences

- An external MCP client (Claude Desktop, etc.) needs only
  `node engine/bin/bc.js mcp --db data/proxy.sqlite` in its config.
- Hook delivery is best-effort: failures land on `conn_event` (`hook_error`),
  never on the proxied connection. A collector should tolerate missed events.
- There is no scripting language for hooks (Burp's Jython equivalent). If a
  check needs logic, it belongs in `engine/tools/passive/` (pure JS, tested).
- The hook payload caps (`maxBytes`, default 64 KiB) apply to heads as well as
  bodies, so a large response head cannot defeat the cap.
