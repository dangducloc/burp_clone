# ADR-14: MCP over stdio sharing REST zod schemas; hooks are observe-only

## Status

Accepted (M12, 2026-11-02; operational boundary clarified 2026-11-25)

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
re-framing? scope re-checks?).

Hook dispatch happens **after Match & Replace, before the request goes on the
wire**, so the hook sees the bytes that are actually sent — not the bytes the
client wrote. Dispatch is synchronous (the webhook call is not awaited) and
never delays the exchange.

The hook configuration lives in the database (`hook` table), not in memory:
a restart must not silently drop the user's hooks.

**Joining request and response events.** The flow row is written by the batch
writer, so at `on_request` time the `flow_id` may still be `null`. Every
exchange therefore gets an `exchange_id` (UUID) that the request and response
hook events share; the `flow_id` shows up once the writer has flushed.

## Consequences

- An external MCP client (Claude Desktop, etc.) needs only
  `node engine/bin/bc.js mcp --db data/proxy.sqlite` in its config. Setup,
  scope requirements, the tool inventory, and troubleshooting are documented
  in [docs/mcp.md](../mcp.md).
- The repository owns the server side of this boundary: MCP transport, tool
  registration and schemas, storage access, scope enforcement, flow recording,
  and audit logging. It does not bundle a target-specific client automation
  script. An external client owns its process lifecycle, request timeouts,
  target selection, payload policy, and interpretation of evidence; none of
  those responsibilities can weaken the engine-side guards.
- Hook delivery is best-effort: failures land on `conn_event` (`hook_error`),
  never on the proxied connection. A collector should tolerate missed events.
- There is no scripting language for hooks (Burp's Jython equivalent). If a
  check needs logic, it belongs in `engine/tools/passive/` (pure JS, tested).
- The hook payload caps (`maxBytes`, default 64 KiB) apply to heads as well as
  bodies, so a large response head cannot defeat the cap.
- Hook payloads redact credential headers by default
  (`Authorization`, `Cookie`, `Set-Cookie`, `Proxy-Authorization`,
  `X-API-Key`, `X-Auth-Token`, `X-CSRF-Token`); `redact_secrets: false` opts
  out per hook.
