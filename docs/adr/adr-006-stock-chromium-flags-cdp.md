# ADR-6: Stock pinned Chromium + flags + CDP — no fork, no system CA

- Status: Accepted
- Date: 2026-10-25 (decided at plan v1; shipped with M3, formalized after M7-lite)

## Context

The clone needs an isolated browser pre-wired to the proxy and the MITM
CA: one command, HTTPS lab browsing with no certificate warnings, and
(since M7) a CDP session for tab context. Options considered:

1. Fork/patch Chromium for tighter control. Rejected: an enormous
   maintenance tail for a tool that must track security updates.
2. Drive the user's daily browser. Rejected: never mix the analyst's
   personal profile (cookies, extensions, history) with pentest
   traffic, and never touch the OS trust store.
3. Playwright/Puppeteer bundled Chromium. Workable, but bundles a
   browser client library we otherwise do not need (see ADR-10) and
   hides the flag contract.
4. Stock Chrome for Testing, pinned, driven by flags + CDP. Chosen.

## Decision

`engine/browser/launcher.js` downloads a **pinned Chrome for Testing**
build via `@puppeteer/browsers` into a local cache (`data/browsers`),
reusing what is on disk. Every run gets a **fresh temp profile**
(`--user-data-dir`) — shared profiles inherit remembered certificate
bypasses and crash-restore bubbles (Gate A lesson). The flag contract
(unit-tested byte-for-byte in `tests/browser-launcher.test.js`):

- `--proxy-server=127.0.0.1:<port>` — all traffic through the engine
- `--proxy-bypass-list=<-loopback>` — the bypass list syntax that
  *forces* loopback through the proxy (a leading `-` negates)
- `--ignore-certificate-errors-spki-list=<RFC 7469 base64 SPKI>` —
  trusts exactly our MITM CA, nothing else; the `sha256/` prefix form
  silently matches nothing (Gate A lesson, see gate-a-record.md)
- `--disable-quic` + `--disable-background-networking` — no UDP/443
  escapes, no component-update noise
- `--remote-debugging-port` (M7) — DevTools, bound by Chromium to
  127.0.0.1 only; the CA key never leaves `data/ca`, and the CA is
  never installed into the OS trust store

Upgrades mean changing one pinned build constant and re-verifying the
flag contract — flags do drift between Chromium versions.

## Consequences

- Zero browser maintenance fork; security updates arrive with the
  pinned-build bump.
- The engine trusts the browser only as a *traffic source* (principle
  9): if CDP or the browser dies, the proxy and every tool keep
  working.
- CDP exposure is loopback-only by Chromium default; the engine treats
  everything the browser reports as untrusted data.
- Isolation is per-run and disposable: profile cleanup happens on
  exit, so nothing persists between sessions on disk.
