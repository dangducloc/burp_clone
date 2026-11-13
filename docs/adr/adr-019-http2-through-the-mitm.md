# ADR-19: HTTP/2 through the MITM, stage 1 — Node's stack, reconstructed flows

- Status: Accepted (revises ADR-5) — extended by stage 2 on 2026-11-13 (below)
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

## Stage 2 — gates, pooling, trailers (2026-11-13)

The backlog's stage-2 item lifted the three stage-1 limits. The decisions:

**Match & Replace and Intercept run on the reconstructed message.** The rule
engine (ADR-11) speaks HTTP/1.1 bytes with head-framing guarantees — that is
its contract, and it is tested against ReDoS and framing-eating rules. Rather
than teach it HPACK, the bridge reuses the representation it already stores:
the h1.1-shaped head (request line tagged `HTTP/2`, `:authority` as Host) plus
the body. The gates run on those bytes exactly where they run on the h1.1
path — rules first (scope-gated, ADR-9), then the intercept hold — and the
rewritten bytes are parsed back into Node's header objects before dispatch.
The intercept editor sees the same reconstructed bytes, with `http: "h2"` in
the hold meta. What is *stored* stays the original (the flow row is written
before the gates, like h1.1); what *flies* may differ. A rule that breaks the
framing falls back to the untouched message instead of corrupting the stream.

**Upstream h2 sessions are pooled per origin** (`engine/proxy/h2_pool.js`).
Stage 1 paid a TLS + h2 handshake per request and closed the session when the
stream settled; a browser loading one page over h2 paid that per subresource.
The pool keys by `host:port`, refcounts active streams (`add`/`take` +1,
`release` once in the settle path — exactly where the per-request session used
to close), evicts on `goaway`/`error`/`close`, and idles a session out after
10 s of no streams. HTTP/1.1 origins stay per-request on purpose: there is no
multiplexing to win, so their branch is unchanged. One implementation lesson:
the pooled session owns its TLS socket — the settle path must release the
session and **not** destroy the socket underneath it, or every pooled session
dies with its first stream (the tests caught it).

**Trailers are reassembled, recorded, and forwarded.** Migration 015 adds
`flow_trailer` (one row per field, `direction` request/response — the
`ws_message` child-table pattern). Both sides' blocks are recorded; response
trailers are forwarded to the h2 client (`respond({ waitForTrailers })` →
`wantTrailers` → `sendTrailers`), request trailers are forwarded to h2
origins. Limits, stated: h1.1-origin translation still drops trailers (their
wire form needs chunked framing we do not synthesize) — recorded, not
forwarded; no rule ever rewrites a trailer block; server push stays off.

**The third Node finding** (join the two in the stage-1 section): a *bodyless*
client request (`session.request()` without a body) is auto-ended by Node the
moment it is created — END_STREAM goes out and no trailer window ever opens;
`wantTrailers` fires only for requests that wrote a body and ended it
explicitly. Verified by probe (`docs/demos/h2-stage2-verify.mjs` sends a POST
for exactly this reason). On the receiving side the ordering is kind:
`'trailers'` fires before `'end'`, so a collector attached at response time
sees the block before the body completes.

Verification: `tests/h2-stage2.test.js` (6 integration tests — rules both
directions, out-of-scope untouched, request hold/edit/drop, response hold/edit,
pooling + GOAWAY reconnect, trailers recorded and forwarded both ways) and
`docs/demos/h2-stage2-verify.mjs` (10 checks against a live engine and an
in-process h2 origin, 10/10 pass).
