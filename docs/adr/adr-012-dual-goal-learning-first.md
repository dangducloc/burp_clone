# ADR-12: Dual goal — learning wins on conflict

- Status: Accepted
- Date: 2026-10-25 (principle since plan v1; formalized at Gate B)

## Context

The project has two goals at once: it is a **learning vehicle** — the
point is to understand HTTP/1.1 byte-by-byte, TLS MITM, proxies, CDP,
and agent safety by building them — and it wants to **ship a usable
product** (a local Burp clone). Normally both pull the same direction;
sometimes they do not. The hand-written parser (ADR-2), the hand-rolled
raw CDP client (ADR-10), and raw-socket TLS MITM are all slower than
their off-the-shelf alternatives (puppeteer, http-parser, mitmproxy
patterns) and were *deliberate* choices, not plan errors.

## Decision

When learning and product speed conflict, **learning wins.** Evidence:

- ADR-2: hand-written lenient parser instead of a library — the
  byte-exactness contract (`parse → serialize` reproduces the wire)
  and the fuzzer-clean confidence are core to everything downstream.
- ADR-10: raw CDP over Playwright — the protocol is the lesson; four
  domains of hand-rolled glue beat a heavy dependency here.
- Plan v5 reorder: the chatbot moved last, giving the S1 spike an
  honest exit ramp — a no-go means the clone stands complete as a
  learning artifact and a useful tool, with nothing sunk into the AI
  phase.

The one standing exception: safety never gets sacrificed for learning
(ADR-7, ADR-9, RE2, size caps) — experiments in blocking, budgets, and
scope must fail closed or fail open *by design*, never unpredictably.

## Consequences

- Milestones take longer than a product-first approach would; accepted.
- Some library-shaped gaps (reconnect/backoff, screenshots) stay open
  until someone wants to learn them.
- Any future "just use the library" shortcut must justify itself
  against what the hand-rolled version would teach.
