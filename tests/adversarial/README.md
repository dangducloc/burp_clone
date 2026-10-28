# Adversarial test servers

Local servers used in integration tests to attack the tool itself (PLAN.md, "Testing and Lab"). Each returns deliberately hostile content; the proxy/UI/agent must survive all of them.

**Status (2026-10-28): nothing implemented here yet.** This directory holds the plan, not the code. The adversarial coverage that does exist today lives inside the regular test files instead:

| Threat | Where it is covered today |
| --- | --- |
| XSS payloads in responses | `tests/api.test.js` — a `<script>` response does not execute in the UI |
| ReDoS-style regex patterns | `tests/rules.test.js` — RE2 keeps them linear (ADR-11) |
| Oversized / bomb bodies | `tests/store.test.js` (blob + size caps), `tests/decoder.test.js` (gzip) |
| Broken chunked encoding | `tests/corpus/broken-chunked.http` via `tests/parser.test.js` |
| Redirect chains across hosts | `tests/repeater.test.js` — per-hop scope re-check (ADR-9) |
| Slow-hanging connections | `tests/proxy.test.js` — client idle timeout |
| TLS handshake failures | `tests/proxy-tls.test.js` — logged to `conn_event` |

Planned servers (each a standalone script under this directory, started by a test):

- XSS payloads targeting the tool's UI (event handlers, `innerHTML` traps, CSP-probing)
- Prompt injection targeting the agent, including markdown image/link exfiltration attempts (AI phase)
- Enormous bodies (exceeding inline threshold and blob caps)
- gzip/deflate/br decompression bombs
- Broken chunked encoding, oversized chunk sizes
- Slow-hanging connections (slowloris-style), stalls mid-body
- Redirect loops, redirect chains across hosts
- WebSocket upgrade then immediate close / garbled frames
- TLS handshake failures, client-cert requests
