# ADR-42: WebSocket tunnel gate, message-level mutation model, and deflate policy

- Status: Accepted
- Date: 2026-12-29
- Companion: [ADR-2](./adr-002-hand-written-http-parser.md) (raw bytes are
  truth), [ADR-11](./adr-011-re2-untrusted-regex.md) (RE2), [ADR-9](./adr-009-two-tier-scope.md)
  (scope)

## Context

WebSocket history shipped read-only: `ws_history.js` parses frames and the
listener forwards every byte after the 101 untouched. Phase 5 needed to hold,
edit, drop, and rewrite socket messages without regressing that byte-exact
passthrough, and without corrupting a permessage-deflate stream whose shared
sliding window makes any un-recompressed mutation poison every later message in
that direction. Editing a whole message also has to produce valid RFC 6455
framing (fresh client mask, minimal lengths, opcode/RSV rules) even when the
original message was fragmented or interleaved with control frames.

## Decision

1. **Two modes decided at the 101.** `createWsTunnel()` snapshots WS intercept
   state, enabled WS rules, flow scope, and the deflate opt-in when the upgrade
   is seen. With interception off and no enabled WS rules, the tunnel stays a
   raw byte pipe and the existing `WsHistory` reader records rows exactly as
   before (the fast path does not gate or buffer). Otherwise each direction is
   driven by `WsGate`, which parses messages, asks the operator/rule hooks, and
   records rows itself — recording is single-source in both modes.
2. **Untouched bytes win.** The gate keeps every raw frame slice of a message
   (including interleaved control frames). Forwarding an untouched message
   writes those exact bytes; only a changed payload is re-encoded.
   Unparsable/oversized framing and gate buffer overflow fail open with a
   typed note; a control frame is always recorded and forwarded, never held.
3. **Message-level mutation with a safe codec.** `ws_codec.js` encodes one
   frame per message with minimal 7/16/64-bit length encoding, always unmasks
   server frames, and masks every client frame with a fresh 4-byte mask
   (injectable RNG for tests). An edited fragmented message collapses into one
   frame of the original data opcode; an unencodable mutation falls back to the
   original bytes with a `ws-framing-unsupported` note. WS rules reuse the
   existing RE2 `applyRuleToSlice` engine with ordered, enable/disable,
   `RULE_MAX_BYTES`, latin1 byte round-trip, and flow-scope gating, matching
   HTTP's semantics; changed payloads record `disposition = edited`,
   `via = rule`, and the original payload.
4. **Compressed directions are never mutated.** A message with `rsv1` set is
   inflated through the existing persistent `DeflateDecoder` for inspection,
   but any edit/drop/matching rule is refused with the typed note
   `ws-compressed-mutation-unsupported` and the original raw bytes are
   forwarded. The operator opt-in is the per-run `--ws-no-deflate` flag: the
   forwarded upgrade request drops `Sec-WebSocket-Extensions` so both peers
   negotiate plain frames; the stored `req_head` keeps the original offer and
   the flow is marked `fidelity = reconstructed`.
5. **Evidence columns travel with snapshot v5.** Migration 032 adds
   `disposition`, `via`, and `original_payload` (capped like `payload`) to
   `ws_message`, and rebuilds `rule` to widen its target CHECK to
   `ws_client_to_server` / `ws_server_to_client`. Any mutated message marks
   its flow `reconstructed`; stored payloads and originals stay capped at 1
   MiB with a truncation note.

## Consequences

- Default traffic stays byte-identical and the existing `ws_history` reader
  contract is preserved; only gated flows pay for buffering, and hold state is
  bounded (32 MiB pending per direction, 30 s auto-forward, disable releases
  held originals).
- Deflate mutation is an honest refusal rather than a silent desync; the
  opt-in strip is all-or-nothing per run, and stored request heads continue to
  show what the client actually sent.
- Protocol-specific decoding (socket.io, STOMP) and HTTP/2 extended CONNECT
  remain out of scope; frames are text/binary/control bytes.
- The plan's "project setting `ws_no_deflate`" is not persisted in v1 because
  the `project.settings` row has no reader/writer surface in the codebase; the
  CLI flag is the sole opt-in until a project-settings API exists.
