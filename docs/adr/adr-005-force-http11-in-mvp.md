# ADR-5: Force HTTP/1.1 in the MVP

- Status: **Revised by [ADR-19](./adr-019-http2-through-the-mitm.md)** (2026-11-13)
- Date: 2026-10-21

> **Revision (ADR-19).** The ALPN pin was a scope decision for the MVP, with
> "full HTTP/2 is post-MVP" written into the decision itself. That item is now
> built: the client-facing TLS offers `h2, http/1.1`, h2 streams go through
> `node:http2` on both sides (with in-place translation for h1.1-only origins),
> and an h1.1 client keeps the byte-exact path exactly as described below. The
> *reason* this was pinned — the hand-written parser cannot read h2 — still
> holds; h2 simply is not read by that parser (ADR-19 §Context).

## Context

Real targets negotiate HTTP/2 via ALPN during the TLS handshake. If the MITM let h2 through, the hand-written HTTP/1.x parser (ADR-2) could not read the flows. Implementing HTTP/2 parsing is a large project on its own.

## Decision

The MITM TLS server sets `ALPNProtocols: ['http/1.1']` — both on the client-facing side (browser ↔ proxy) and on the upstream side (proxy ↔ origin, where the proxy acts as TLS client). Full HTTP/2 (via built-in `node:http2`) is post-MVP, listed in the backlog for M12+.

## Evidence at Gate A

- Recorded `tls_info` for real flows shows `"alpn": "http/1.1"` on both sides of intercepted sessions.
- Real browsing (Juice Shop over the TLS terminator, plus public sites) works end-to-end through the MITM with no protocol errors.
- 50 concurrent HTTPS connections stable (automated test).

## Consequences

- MVP scope cut massively: the parser only needs HTTP/1.x semantics.
- h2-only servers (no http/1.1 fallback) cannot be MITM'd — rare in practice and in labs; the limitation is documented in the README/limitations.
- Clients offering h3/QUIC are already handled by `--disable-quic` in the browser launcher.
