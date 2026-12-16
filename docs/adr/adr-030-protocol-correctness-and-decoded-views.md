# ADR-30: Protocol semantics, bounded I/O, and shared decoded views

- Status: Accepted
- Date: 2026-12-16 (Phase 2, Stage 1)

## Context

The proxy and Repeater disagreed on response completion. HEAD/204/304 could
wait for bodies that never exist, interim `1xx` was only handled by the proxy,
and valid chunk extensions were rejected by the completion scanner. The shared
sender also read responses without a hard cap and only timed the response read,
not connection establishment. Decoder and WebSocket inflate paths could bypass
the output limits already present in `decodeContent()`.

Separately, optional dependency injection let `bc serve`, h2, Intruder, and MCP
silently skip observe-only hooks. Crawler and structured probing decoded bodies
differently from REST, so chunked+gzip HTML forms and links were missed.

## Decision

- One completion helper receives request method and status. HEAD, 1xx, 204,
  and 304 complete at the head. Proxy and Repeater both skip interim responses
  and accept valid chunk extensions. Incomplete bodies fail on early close.
- The shared sender uses a connect-to-response deadline and a hard response
  byte cap. Content-Length completion avoids repeated whole-response concat;
  chunked completion remains bounded by the cap.
- Decoder gzip and WebSocket permessage-deflate enforce output limits before
  accumulation. Raw bytes remain the source of truth; decoding is only a view.
- `engine/http/flow_view.js` centralizes transfer/content decoding for REST,
  crawl, passive scan, endpoint context, and form mutation.
- `bc serve`, `browser open`, h2, Intruder, Macros, and MCP receive the same
  `HookRegistry`. h2 hook dispatch is isolated in `h2_hooks.js` so the bridge
  stays within the source-size ratchet. Browser navigation remains
  observation-only under ADR-29, and UI scope badges use the engine verdict.

## Consequences

- Response behavior is consistent across proxy and tool send paths, with
  bounded memory and explicit terminal errors.
- Request/response hooks fire on every production send path with one exchange
  ID, rather than depending on a caller to remember an optional registry.
- Chunked+gzip links and forms are discovered through the same decoded view as
  REST rendering; stored wire bytes are unchanged.
- Regression coverage includes HEAD/204/304, `100 → 200`, chunk extensions,
  response caps, decompression bombs, h2 and MCP hooks, and real `bc serve`
  composition.

See `engine/http/parser.js`, `engine/pipeline/send_io.js`,
`engine/http/flow_view.js`, `engine/proxy/h2_hooks.js`, and
`docs/demos/stage1-verify.mjs`.
