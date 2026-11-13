# ADR-18: The browser bridge is an unpacked MV3 extension the launcher injects

- Status: Accepted
- Date: 2026-11-12 (post-MVP backlog)

## Context

Two things are true of the managed browser but invisible to the proxy:

1. **DOM sinks.** A page that does `element.innerHTML = location.hash` reaches
   script without a request. The proxy sees the navigation and the subresource
   fetches; it cannot see the assignment. Nothing in the engine can.
2. **"Send this page to Repeater".** The page has no idea which flow it is: the
   proxy recorded it, the browser only has a URL. The action is useful (it is
   faster than finding the flow in History) but it needs a translation step.

Options considered: a `chrome.debugger`-based recorder (a second capture path,
competing with the proxy and needing the debugger banner), a `webRequest`
observer (MV3 restricts it, and it cannot read bodies anyway — the proxy
already has them), or a small extension that does exactly these two jobs and
nothing else. The first two duplicate the proxy; the third is additive.

## Decision

**An unpacked MV3 extension, shipped in the repo, loaded by our own launcher.**

- `browser-extension/` holds it; `buildLaunchFlags()` adds
  `--load-extension=<dir>` **and** `--disable-extensions-except=<dir>`, so only
  this directory loads into the managed browser.
- **Sink hook** (`sink-hook.js`, MAIN world, `document_start`, every frame)
  wraps `innerHTML`/`outerHTML` setters, `insertAdjacentHTML`,
  `document.write`/`writeln`, indirect `eval`, and the `setAttribute` shapes
  that reach script (`on*`, `srcdoc`, `javascript:` in `href`/`src`/`action`).
  Each hook calls through inside a `try`/`catch`: a page must run identically
  whether or not the extension is there. Deliberately **not** hooked, because
  they cannot be wrapped reliably or are not JS-visible assignments: a direct
  `eval("…")` call (the intrinsic), `new Function(…)`, script-element
  injection, and inline handlers created by the HTML parser. The README says
  so.
- **Bridge** (`bridge.js`, ISOLATED) forwards the hook's `postMessage` to the
  service worker. `event.source` is *not* compared to `window` — a MAIN-world
  message's source is not the ISOLATED world's `window` object (that check
  silently drops everything).
- **Worker** (`background.js`) batches reports to
  `POST /v1/browser/dom-sinks` (25 per batch, 2 s flush, queue capped, badge
  shows the backlog). A page value travels capped at 2048 chars with its true
  length; the hook stops after 200 reports per frame.
- **Engine side**: migration 014 (`dom_sink_event`), and the endpoint links
  each report to the newest flow the proxy recorded for that URL (exact target
  first, then path) — so a sink sits next to the request it came from.
- **Which engine?** The launcher copies the extension to
  `data/extension-<apiPort>` and writes `config.json` with the API URL it is
  serving, so the bridge reports to the right port with no manual step.
  Precedence: the options page (chrome.storage) → `config.json` → the 8081
  default. One copy per port, because two `bc` processes sharing one directory
  overwrite each other's config (observed live: `bc browser open` clobbered a
  running `serve`'s config with 8081).
- **Send to Repeater**: `POST /v1/browser/send-to-repeater {url}` resolves the
  flow, emits a `browser` bus event, and the UI opens Repeater with it. The
  context menu and the popup button both use it.
- **Never required**: no engine → reports queue; no extension → everything else
  works exactly as before.

## Consequences

- The feature lives *in the browser*, so it only applies to the browser we
  launch. A user's own browser is out of scope by design (no CA, no extension).
- A page can post the same message shape itself: sink reports are data, stored
  as data and rendered as text. The engine does not treat them as trusted, and
  the UI does not act on them.
- **MV3 constraints are real and were learned the hard way**: a service worker
  may not use dynamic `import()` (the HTML spec forbids it), which is why the
  launcher's config is JSON fetched with `chrome.runtime.getURL` + `fetch`
  rather than a module. That is written down because the error ("import() is
  disallowed on ServiceWorkerGlobalScope") is only visible from inside the
  worker, and `tests/extension-bridge.test.js` now covers the resolution order
  by running the worker in a VM with stub `chrome` APIs.
- The service worker is best-effort: Chrome may stop it between batches, which
  is why the queue is flushed eagerly and the startup probe (a harmless GET)
  makes wiring observable.
- Verified by 13 engine/extension tests (including the hook evaluated in a VM
  against a fake DOM, and the worker's engine-URL resolution) and a live run in
  the pinned Chromium: a real sink was stored as
  `innerHTML = "<img src=x onerror=alert(1)>"` linked to its flow and shown in
  the Browser tab, and `send-to-repeater` switched the UI to Repeater with that
  flow loaded.
