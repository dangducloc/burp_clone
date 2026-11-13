# ADR-19: HTTP/2 through the MITM, stage 1 — Node's stack, reconstructed flows

- Status: Accepted (revises ADR-5)
- Date: 2026-11-13 (post-MVP backlog)

## Context

ADR-5 forced HTTP/1.1 with an ALPN pin because the hand-written parser could
not read h2, and "full HTTP/2 is a large project on its own". The backlog then
asked for exactly that: h2 on both sides of the MITM, one flow per stream.

Four things had to be decided before code:

1. **Where does the h2 stack come from?** Hand-written (frames + HPACK,
   including the canonical Huffman tables) or `node:http2`.
2. **What is a "raw flow" for h2?** ADR-2 stores the bytes that crossed the
   wire. h2 has no byte-exact request/response in that sense: there are frames,
   an HPACK-encoded header block and a per-connection dynamic table.
3. **What happens when the client speaks h2 and the origin does not?**
4. **How does the client-facing TLS advertise h2?** ADR-5 pinned `http/1.1`
   per connection, and the MITM builds its TLS socket per CONNECT.

## Decision

**The stack is Node's.** `engine/proxy/h2_bridge.js` hands the h2 socket to
`http2.Server` and bridges every stream to the origin with `http2.connect`
(h2) or `https.request` over the same negotiated socket (h1.1). A hand-written
h2 parser was rejected: an HPACK decoder is a project the size of the HTTP/1.x
parser, and a subtly wrong one corrupts every header it touches — the opposite
of the byte-exactness ADR-2 exists to protect. The HTTP/1.x path keeps its
hand-written parser and its byte-exact contract untouched.

**h2 flows are `fidelity = reconstructed`.** The schema already had the label.
A flow stores the request line (`GET /path HTTP/2`), the decoded headers (with
`:authority` mapped to `Host`), the body bytes and the status — everything
History, search, the sitemap and the viewer need — and says plainly that the
wire form is Node's framing, not a byte-exact capture. ADR-2 stays true where
it can be honored; for h2 it is deliberately narrowed and labeled.

**The client-facing ALPN now offers `h2, http/1.1`** (ADR-5 revised). ADR-5
pinned http/1.1 because nothing could read h2; that reason is gone. An h1.1
client still gets the byte-exact path unchanged — the same manual `TLSSocket`
with the same parser, chosen by `alpnProtocol`.

**Translation is part of the feature.** If the origin answers ALPN with
http/1.1, the bridge translates in place (pseudo-headers ↔ request line,
hop-by-hop headers dropped, `:status` ↔ status line) over the socket it already
negotiated, so the browser never has to fall back. Only the 200-OK path of
translation is claimed: no trailers, no push → see below.

**Stage-1 limits, stated rather than implied:**

- Match & Replace and Intercept do **not** run on h2 traffic. They rewrite
  HTTP/1.x bytes; rewriting an h2 stream means re-encoding header blocks, and
  that is stage 2 with its own tests.
- The upstream connection is one per request, the same shape the HTTP/1.x path
  uses today; no session pooling beyond that.
- Server push is disabled on our side; trailers are not reassembled.
- The flow is written when the request body ends (so the row is complete from
  the first read) and finished when the response ends.

**Two implementation findings that are easy to lose and expensive to rediscover:**

1. `http2.Server.emit("connection", socket)` works only for a *plain* socket.
   A server-side `tls.TLSSocket` we built ourselves (the CONNECT pattern)
   yields a session that then goes silent — the preface is consumed, no stream
   is ever created, and no error is raised. Tried: direct handover, a `Duplex`
   shim, delayed handover (that one crashes inside Node: `kHandle.receive` of
   undefined). The fix that works is a loopback hop: the TLS socket is piped to
   `127.0.0.1:<ephemeral>` and the h2 server gets that raw socket. The CONNECT
   context is keyed by the loop connection's source port, which the server side
   sees as `remotePort`.
2. `holder.id` must be read *inside* the batch writer's callback. A fast
   response settles before `createFlow` has run, so the id is still `-1` and
   the finish is silently skipped — the same lesson the WebSocket recorder
   learned (and `tests/h2.test.js` now covers the finished status).

## Consequences

- A browser through the MITM gets h2 for h2 origins (verified live: a local h2
  origin plus `www.google.com`, `update.googleapis.com`,
  `android.clients.google.com`, `accounts.google.com`, all `HTTP/2 complete`,
  and a page whose `fetch()` over h2 set the document title from the JSON).
- h1.1 clients are untouched: the same parser, the same byte-exact flows
  (the existing proxy/TLS suites still pass unchanged).
- Scope semantics are unchanged: h2 is the browser-facing path, so ADR-9
  tier 1 applies (forward and flag), and the flow is flagged `in_scope`
  exactly like h1.1 traffic.
- What a reader loses on an h2 flow: interleaving with other streams, frame
  boundaries, and HPACK state. What they keep: the request, the headers, the
  body, the status — and an honest `reconstructed` label.
- If byte-exact h2 is ever required (for h2-aware M&R or for teaching), the
  path is a hand-written framing + HPACK layer behind the same `h2_bridge`
  seam: the bridge's job (one flow per stream, bodies, records) would not
  change.
