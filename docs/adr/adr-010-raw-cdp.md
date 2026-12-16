# ADR-10: Raw CDP client instead of Playwright connectOverCDP

- Status: Accepted
- Date: 2026-10-25 (decided while building M7-lite; replaces the planned 1–2 day spike)

> **Current-state note (ADR-29, 2026-12-15):** raw CDP remains the transport
> decision. Fetch navigation blocking is now only an optional low-level helper;
> production `createBrowserRecorder` does not enable it. The blocking language
> below is historical, while ADR-9's forward-and-flag manual-browsing contract
> is authoritative.

## Context

M7 needs the engine to observe and control the isolated Chromium that
M3 launches: list tabs, correlate proxy-captured flows to tabs, block
out-of-scope navigations, and disable cache. The browser is already
ours (pinned Chrome for Testing, ADR-6), so the only question is which
client talks to its DevTools endpoint. The plan reserved a spike to
choose between two options:

1. Playwright `connectOverCDP()` — mature client, but drags Playwright
   (and its expectations about how the browser was launched) into the
   engine as a large dependency, for features we mostly do not need.
2. Raw CDP — speak the DevTools WebSocket protocol directly with
   Node's built-in global `WebSocket` and `fetch`. Zero dependencies.

An honest spike showed the M7 surface is tiny: `Target.setDiscoverTargets`
/ `setAutoAttach` for tabs, `Network.enable` + `setCacheDisabled` for
request observation, `Page.enable` for frame info, and `Fetch.enable`
(pause Document requests, `failRequest` out of scope) for navigation
blocking. That is four domains over one WebSocket — well under the
size where a client library pays for itself.

## Decision

M7 ships a hand-rolled minimal CDP client (`engine/browser/cdp.js`):
a `CdpConnection` that routes command ids to replies and dispatches
events, and a `CdpBrowserSession` that tracks tabs, auto-attaches to
pages, feeds `Network.requestWillBeSent` into the flow correlator,
disables cache, and blocks out-of-scope document navigations via the
Fetch domain. No Playwright anywhere in the engine.

## Consequences

- No new dependency; CDP traffic is fully visible in our own code,
  which fits the project's learning goal (ADR-12) — the protocol is
  the lesson, not a black box.
- The client is intentionally minimal: no reconnect/backoff, no
  screenshots, no DOM snapshots in M7-lite. A dropped connection
  degrades to "no tab context", never to broken proxying — the browser
  is just one traffic source (principle 9).
- We own the protocol glue: when Chromium renames a domain (it does),
  the fix is a small patch here, not a Playwright upgrade cycle.
- The socket is injectable into `CdpConnection` precisely so tests can
  drive the session with synthetic protocol traffic and no real
  browser (and no `ws` dev dependency for a fake server).
