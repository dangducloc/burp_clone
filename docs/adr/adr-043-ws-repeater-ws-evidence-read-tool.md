# ADR-43: WS Repeater (operator-only client) and the WS evidence read tool

- Status: Accepted
- Date: 2026-12-29
- Companion: [ADR-42](./adr-042-websocket-gate-mutation-deflate.md) (tunnel
  gate + deflate policy), [ADR-9](./adr-009-two-tier-scope.md) (scope),
  [ADR-14](./adr-014-mcp-observe-only-hooks.md) / [ADR-27](./adr-027-local-api-trust-boundary.md)
  (MCP tool boundary + local API trust)

## Context

Phase 5's second half needed the WebSocket answer to the HTTP Repeater: a
client that opens a socket to a recorded upgrade, sends hand-crafted frames,
and watches replies — without creating a second unguarded send path. The HTTP
side already has the exact guard stack (scope pre-socket, kill switch with an
in-flight cut, one flow per send, single sender); the danger was a WS client
that bypasses it. MCP also needed WS evidence, and the cheapest design — a
`send_ws_frame` tool — would hand automation a socket surface the plan
explicitly rules out (I-44: the WS Repeater is operator-only).

## Decision

1. **One session = one flow, through the same guards.**
   `engine/tools/ws_repeater/` builds one `flow` row per session
   (`source = ws_repeater`, scheme `ws|wss`, status 101 recorded from the real
   upgrade reply). Before any socket: `matchScope()` refuses out-of-scope
   targets (audited `send-blocked-out-of-scope`), then
   `assertSendAllowed(db, "ws_repeater")` — `ws_repeater` is deliberately not
   in `AUTOMATION_SOURCES`, so a *network* freeze keeps operator traffic
   working while a *global* freeze refuses new sessions (423). The session
   registers in-flight for its whole life, so a freeze cut or engine shutdown
   destroys the socket and the flow ends `aborted`; a normal close (including
   the idle timeout) ends it `complete`.
2. **The handshake is rebuilt, never replayed.** `handshake.js` regenerates
   `Sec-WebSocket-Key` per open, strips body/framing and extension headers
   (sessions are always plain — no deflate to inflate, every frame mutable),
   preserves recorded Cookie/Authorization/Origin and application headers,
   and verifies the 101 status plus `Sec-WebSocket-Accept` before the session
   exists. A non-101 reply is a typed `ws-repeater-handshake-failed` error
   carrying the HTTP status, and the flow still records what came back.
3. **Frames ride the existing codec and reader.** Client frames are written
   with `ws_codec.encodeFrame` (always masked, fresh mask per frame); server
   frames are read by the same `WsHistory` reader the tunnel uses (64 MiB
   frame cap, 1 MiB stored payload truncation with a note). Every message —
   sent and received — persists as a `ws_message` row in wire order with
   `disposition = forwarded`, so History, search, snapshots, and the MCP read
   tool treat a Repeater session exactly like a proxied upgrade. Server pings
   are answered automatically and recorded, so the origin keeps the session.
4. **MCP reads evidence; it never opens sockets.** The MCP surface gains one
   read-only tool, `get_ws_messages(flow_id, limit, offset)`: bounded
   summaries (direction, opcode, size, disposition, via, note, timestamp,
   UTF-8-only redacted text preview capped at 2048 chars) through the same
   redaction pipeline and oversized-list envelope as every other egress
   surface. Binary frames report their size, never bytes. There is no WS
   open/send tool at any layer of MCP, and the shared
   `tests/mcp-expected-tools.js` fixture (asserted in every launch mode)
   fails if one is added without a deliberate decision.
5. **The REST surface is operator-auth'd with the Repeater's error mapping.**
   `POST /v1/ws-repeater/open` (from a recorded 101 flow or an explicit
   target plus header edits), `POST .../send`, `POST .../close`,
   `GET /v1/ws-repeater/sessions`. Errors map 400/403/422/423/502 exactly like
   `routes/repeater.js`. Frame arrivals emit metadata-only `ws_repeater` bus
   events; payloads are read back through `GET /v1/flows/:id/ws`, never
   streamed.

## Consequences

- The operator gets hand-crafted-frame testing with the same accountability
  as every other engine send: scope, freeze, cut list, flow recording, audit.
- Idle sessions self-close after 60 s without traffic (both directions), and
  the close handshake carries a 1 s force-close grace — a stuck peer cannot
  hold the engine's shutdown.
- Sessions are runtime state: a restart drops live sockets (the flow row
  remains as evidence); only the operator can re-open one.
- `get_ws_messages` keeps the secret boundary (Stage 1.2) intact for frames:
  previews are redacted, binary bytes never leave, and oversized stored
  payloads surface their truncation note instead of pretending completeness.
- The UI gains a 14th routeable tool (`WsRepeaterTab`) wired to the same
  events; "Send to WS Repeater" appears on recorded 101 flows in History.
