# Gate A record: trustworthy proxy (byte-exact + TLS)

- Outcome: **PASS**
- Date: 2026-10-21
- Gate position: after M2, before any UI/agent work

## Criteria and evidence

| Criterion | Evidence |
| --- | --- |
| Juice Shop over HTTPS through the proxy, CA trusted in the test profile | Chrome for Testing 155 + `--ignore-certificate-errors-spki-list` (plain base64 pin) — manual browsing of multiple real sites with no interstitial, plus automated headless probe |
| Correct SANs | Automated test (per-host leaves, IP SANs for IP hosts) + browser certificate details (`CN=localhost`, issued by `CN=burpclone-ca`) |
| 50 concurrent connections stable | Automated test (`proxy-tls.test.js`) |
| Flows carry full raw data | Automated tests; recorded `tls_info` (`TLSv1.3`, `alpn: http/1.1`, `sni`) |
| Deliberate TLS failures logged to `conn_event` | Automated test |
| WebSocket passthrough byte-for-byte after 101 | Automated test |
| No QUIC/UDP-443 escape from the browser | `netstat` check during real browsing: empty |
| Byte-exactness | Corpus round-trips + fast-check properties + jazzer fuzzing clean (200k+ runs per session) |

## Bugs the gate caught (the real value)

1. **Proxy self-loop** — a request targeting the proxy's own listener made it connect to itself forever (16,452 junk flows before anyone noticed). Fixed with an `isSelfTarget` guard: 502 + `conn_event` + flow marked `error = "self-loop"`, tested.
2. **SPKI pin format** — Chromium expects the plain RFC 7469 base64 SPKI fingerprint; the demo printed `sha256/<base64>`, which Chromium silently matches against nothing. Diagnosed by headless bisect + reading `services/network/ignore_errors_cert_verifier.cc` (chain-wide SPKI match, `verify_result` reset to OK). Fixed in the demo script with a warning comment.

## Operational findings (for M3)

- Microsoft Edge shows an "unsupported command-line flag" banner and does not honor the SPKI list — Chrome for Testing (ADR-6) is required; commercial browsers are unusable for silent MITM.
- Chromium's built-in pins for Google properties cause `error`/`aborted` flows for those hosts through the MITM — expected, harmless lab noise; background traffic gets disabled by launcher flags in M3.
- A browser profile shared between different Chromium browsers inherits remembered certificate bypasses ("Not secure" state) — always launch with a fresh `--user-data-dir`.
