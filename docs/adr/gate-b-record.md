# Gate B record: clone usable end-to-end without AI

- Outcome: **PASS**
- Date: 2026-10-25
- Gate position: after M7 (plan v5 redefinition — the AI phase starts only now, if ever)
- Definition (plan §1): one command opens the isolated browser; browsing an HTTPS
  lab shows no certificate warnings and lands in History as raw bytes; Intercept,
  Match & Replace, Repeater, and Decoder all work; malformed requests go out
  byte-for-byte intact; the browser supplies tab/initiator context and is blocked
  when navigating outside scope.

> **Current-state note (2026-12-15, ADR-29):** this document preserves the
> historical 2026-10-25 Gate B run, including its then-active CDP navigation
> block. Current production `createBrowserRecorder` does not arm Fetch and does
> not emit `nav_blocked`: manually browsed traffic is forwarded, recorded, and
> flagged under ADR-9, while tool traffic is hard-blocked by the shared sender.
> The navigation criterion and evidence below are therefore historical, not a
> description or acceptance test of the current recorder. The remaining CDP
> navigation tests cover an optional low-level helper only.

## Criteria and evidence

| Criterion | Evidence |
| --- | --- |
| One command opens the isolated browser, HTTPS lab clean, full raw bytes in History | `bc browser open` (M3 launcher, ADR-6 flag contract unit-tested); Gate A record covers MITM + SPKI pin; raw bytes stored pre-parse since M1 (ADR-2, corpus + fuzz clean) |
| Intercept: UI edits reach the real server, one held connection never stalls others | `tests/intercept.test.js` + M5 live testing (idle-timeout suspend fix) |
| Match & Replace: ordered, per scope, ReDoS-proof | `tests/rules.test.js` (RE2, size caps, ADR-11) |
| Repeater: malformed requests sent intact, flows in History, follow redirects, scope hard-block | `tests/repeater.test.js` + M6 sender tests (ADR-9 tier-2 block audited per hop) |
| Decoder: base64/hex/url/html/gzip/JWT | `tests/decoder.test.js` |
| Flow↔tab correlation ≥ 95% high confidence on a lab session | **`docs/demos/m7-cdp-verify.mjs`**: Juice Shop — 45/45 page flows correlated (100%), all 0.9 confidence; built-in local origin — 28/28 (100%) |
| Out-of-scope navigation blocked by the engine | Same run: exactly 1 `nav_blocked` event, 0 out-of-scope flows reached the proxy (blocked at the CDP layer before DNS); also covered by unit tests incl. fail-open behavior |
| Closing the browser cleans the profile | `tests/browser-launcher.test.js` (exit + close paths) |
| XSS-safe UI, strict CSP, sandboxed rendering | M4 (`<script>` in responses does not execute — shipped with M4 verification) |

## Bugs the live gate run caught

1. **Port in correlation keys** — `urlKey` used `URL.host` (with `:3000`) while
   flow keys used the bare host, so lab traffic on non-default ports would never
   have paired. Fixed: both keys are `hostname:effective-port`.
2. **Port in scope matching** — `navInScope` passed `URL.host` into the host
   regex; with the natural anchored rule `^127\.0\.0\.1$` the first live run
   blocked the *in-scope* lab pages themselves. Fixed to `URL.hostname`;
   regression test with an anchored rule added.
3. **Fetch pause could hang forever** — if the scope callback threw, the
   out-of-scope check aborted before `continueRequest`, leaving the navigation
   paused indefinitely. Fixed: scope evaluation fails open (tier-1 browsing
   must never break, ADR-9); unit-tested.
4. **False verify metric** — Chrome's own background services (update/sync)
   legitimately cross the proxy as tier-1 traffic with no page session and can
   never correlate; the verification now measures correlation over *page*
   (in-scope) flows only.

## Operational findings

- Chrome's background services still produce a handful of out-of-scope flows
  (update checks, variations) despite `--disable-background-networking` —
  expected tier-1 behavior: forwarded, flagged, ignorable in the UI by the
  in-scope filter.
- `--headless=new` speaks CDP identically to headed mode; the verification runs
  are fully unattended and re-runnable (no display needed).

## AI phase decision point

With Gate B passed the clone is usable end-to-end without AI. The next planned
milestones are M9 (Intruder), M10 (Macros/Sitemap/Comparer), M12 (MCP/export)
— all AI-free — and the optional S1 spike decides whether the chatbot phase
starts at all (ADR-12: a no-go leans learning-first and the project stays
useful).
