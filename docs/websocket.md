# WebSocket parity (Phase 5)

The proxy treats WebSocket upgrades as first-class traffic: byte-exact
passthrough with frame history by default, and message-level interception,
RE2 rules and a guarded operator client when the operator asks for them. This
document is the honest surface list — what mutates, what never does, and where
the caps are.

## The fast path stays byte-exact

An upgrade whose 101 the proxy forwarded with WS interception off and no
enabled in-scope WS rule is a pure tunnel: every byte — handshake, frames,
close — crosses unchanged, and the reader (`engine/proxy/ws_history.js`)
records one `ws_message` row per reassembled message for History. Raw bytes
are the source of truth (ADR-2): the reader never rewrites, and a frame it
cannot parse costs a message row with an explanatory note, never a dropped
byte on the wire.

The reader handles text/binary/close/ping/pong, fragmentation, client
masking, and permessage-deflate inflation for *display*. Stored payloads are
capped at 1 MiB (`ws_message.payload`), with the pre-truncation length in
`size` and an honest `note` (`truncated at 1048576 bytes`). A single frame
larger than 64 MiB stops the stream read for that direction (also noted);
the wire bytes themselves are unaffected — this is a storage guard, not a
protocol filter.

## Interception (message level)

With WS intercept enabled (Intercept tab, its own toggle next to the HTTP
one), complete messages — after reassembly, before they touch the wire — are
held in the intercept queue:

- **Hold** direction-independently: one side held does not stall the other.
- **Edit** the payload; the engine re-encodes the frame with correct RFC 6455
  framing (fresh client mask, minimal length, unmasked server frames) and
  marks the flow `fidelity = reconstructed`.
- **Drop** a message: the peer never receives it; the row records what would
  have been sent (`original_payload`).
- A hold auto-forwards the original after the queue timeout (30 s), so a
  real-time app is never stalled by a forgotten item. Disabling WS intercept
  releases everything held.

Control frames (close/ping/pong) are recorded but never held: holding them
would break the close handshake and liveness.

## Match & Replace on frames

The shared RE2 rules engine gained two targets: `ws_client_to_server` and
`ws_server_to_client`. Rules run per direction, in `order_index` order,
before the intercept gate, on in-scope flows only. An edited frame is
re-encoded like an intercept edit and the row carries
`disposition = edited, via = rule` plus the original payload.

## The deflate policy (honest limits)

`permessage-deflate` compresses payloads, and the deflate window spans
messages (context takeover). Consequences, stated rather than hidden:

- **Reading works.** The tunnel inflates compressed frames for display over a
  persistent inflate stream per direction.
- **Mutating a compressed message is refused** (`ws-compressed-mutation-unsupported`):
  re-compressing with a different window would desync the peer's inflater.
  The original bytes are forwarded unchanged and the row notes the refusal.
- **`--ws-no-deflate`** (opt-in on `bc serve`) strips
  `Sec-WebSocket-Extensions` from forwarded upgrade requests, so sessions
  negotiate plain frames and every message becomes mutable. The stored
  request head keeps what the client originally offered, and the flow is
  marked `reconstructed` (ADR-042).

WS Repeater sessions are always plain: the Repeater strips extension offers
when it rebuilds the handshake, so operator-edited frames are always legal.

## WS Repeater (operator-only client)

The Repeater (`engine/tools/ws_repeater/`) is a guarded WebSocket client for
hand-crafted frames — the WebSocket answer to the HTTP Repeater:

- **Open** from a recorded 101 flow (History detail → **+ WS**) or an explicit
  `ws://`/`wss://` target. The handshake is rebuilt, never replayed:
  `Sec-WebSocket-Key` is regenerated per open, body/framing headers are
  stripped, extension offers are stripped, and recorded
  Cookie/Authorization/Origin headers are preserved so the origin sees the
  same identity. A non-101 reply is a typed error
  (`ws-repeater-handshake-failed`) carrying the HTTP status, and the flow
  records what came back.
- **Send** text/binary/ping/pong/close frames. Client frames are always
  masked with a fresh mask per frame; reserved opcodes are refused.
- **Watch** replies live: frames land in `ws_message` in wire order
  (sent = `client_to_server`, received = `server_to_client`) and the UI
  appends them as the `ws_repeater` bus events arrive. Server pings are
  answered automatically (and recorded) so the origin keeps the session.
- **Close** with a real close handshake; the flow finishes `complete` when
  the socket ends, `aborted` on a kill-switch cut or engine shutdown. An
  idle session (60 s without traffic either way) closes itself.

One session = one flow (`source = ws_repeater`, scheme `ws`/`wss`, status
101), so History, search, snapshots and `get_ws_messages` treat it exactly
like a proxied upgrade.

### The guards (I-44)

In order, before any socket exists:

1. **Scope** — the target must match the current scope rules; an out-of-scope
   open is refused with `out-of-scope` and the origin sees no connection.
2. **Kill switch** — a global freeze refuses new sessions (`frozen`, 423). A
   *network* freeze deliberately does not: `ws_repeater` is operator traffic,
   the same class as the HTTP Repeater.
3. **In-flight cut** — a live session registers with the kill switch, so a
   freeze cut while it runs destroys the socket (bounded wait, honest cut
   list) and the flow ends `aborted`.

Engine shutdown closes every session the same way. There is no MCP tool that
opens a socket or sends a frame — `get_ws_messages` is read-only, and the
shared tool-list guard (`tests/mcp-expected-tools.js`) fails if a WS send
tool is ever added without a deliberate decision.

## REST surface

| Route | Purpose |
| --- | --- |
| `POST /v1/ws-repeater/open` | Open a session from `flow_id` or an explicit target (+ header edits) |
| `POST /v1/ws-repeater/sessions/:id/send` | Send one frame (`opcode: text\|binary\|ping\|pong\|close`, `payload_b64`) |
| `POST /v1/ws-repeater/sessions/:id/close` | Start the close handshake (optional RFC 6455 `code`) |
| `GET /v1/ws-repeater/sessions` | Live sessions: id, flow, target, state, frame count |
| `GET /v1/flows/:id/ws` | The frames themselves (all tunnels, in wire order) |

Error mapping mirrors the HTTP Repeater: 400 invalid input, 403 out-of-scope,
422 not-a-websocket-flow / session-not-open, 423 frozen, 502 typed
handshake failures with the origin's status.

## Threat model framing

Frame payloads are target-controlled data — untrusted by the same rule as
response bodies:

- **Storage caps bound the damage**: 1 MiB stored payloads, 64 MiB frame
  reads, bounded intercept queue and hold timeouts. A chatty socket cannot
  grow the project file without bound.
- **Mutation is frame-scoped**: only complete, plain messages are ever edited;
  compressed mutation is refused, never guessed.
- **The Repeater is operator authority**: scope-checked pre-socket, freeze-
  guarded, cut with the kill switch, audited by the same audit trail as every
  other send. It extends the operator's hands, not the agent's.
- **Event streams carry metadata only**: `ws_message` and `ws_repeater` bus
  events name the flow, direction, opcode and size; payloads are fetched
  explicitly through the REST row endpoint, so a chatty socket cannot stream
  megabytes through `/v1/events`.
- **MCP egress is summarized and redacted**: `get_ws_messages` previews are
  UTF-8-only, redacted, capped; binary frames report size, never bytes
  (docs/egress.md inventory, Stage 5.4).

Non-goals (stated in the plan): no WS over HTTP/2 extended CONNECT, no
re-compression of deflate payloads, no agent-driven WS sends, no
protocol-specific decoding above frames (socket.io/STOMP etc. stay out).
