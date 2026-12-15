# burpclone bridge (MV3)

An unpacked Chrome extension the managed browser loads automatically
(`bc browser open`, `bc serve` → Open Browser). It does two things the proxy
cannot do for itself:

1. **DOM XSS sinks.** The proxy sees requests; it cannot see that a page
   assigned a URL fragment into `innerHTML`. A MAIN-world hook
   (`sink-hook.js`) wraps the assignment sinks and reports each hit; the
   engine stores them and the Browser tab lists them next to the flow the page
   most likely belongs to.
2. **Send this page to Repeater.** Right-click a page (or open the popup) and
   the engine resolves the newest flow the proxy recorded for that URL and
   opens it in Repeater — the one action that is faster from the page than
   from the UI.

## Files

| File | World | Job |
| --- | --- | --- |
| `sink-hook.js` | MAIN (page) | wraps `innerHTML`/`outerHTML`, `insertAdjacentHTML`, `document.write`/`writeln`, `eval` (indirect), and the `setAttribute` shapes that reach script; posts a message per hit |
| `bridge.js` | ISOLATED | forwards those messages to the service worker |
| `background.js` | worker | batches reports to `<engine>/v1/browser/dom-sinks`, context menu + popup for send-to-Repeater |
| `popup.html/js` | — | engine status, sink counter, send-to-Repeater button |
| `options.html/js` | — | the engine API URL + per-run credential (default `http://127.0.0.1:8081`) |

## Rules it follows

- **Never break the page.** Every hook calls through to the original inside a
  `try`/`catch`, and a page that breaks `postMessage` only loses the report.
- **The engine being down changes nothing.** Reports queue in the worker
  (capped) and a badge shows the backlog; the page behaves identically.
- **Only the value the page already handed to the sink** is reported, capped
  at 2048 characters with its true length, and the hook stops after 200
  reports per frame.
- **Nothing is taken from the profile.** The launcher loads *only* this
  directory (`--load-extension` + `--disable-extensions-except`).
- **Engine calls use the per-run bearer.** Launcher copies receive the paired
  engine URL and credential in `config.json`; manual custom endpoints need the
  credential from `data/runtime/api-<port>.json`. Worker requests omit browser
  cookies and never mix one engine's URL with another engine's credential.

## What is not hooked (stated, not hidden)

A *direct* `eval("…")` call uses the intrinsic and cannot be wrapped from a
content script. `new Function(…)`, script-element injection, and inline
handlers created by the HTML parser are not reported: they are either
unreliable to wrap or invisible as JavaScript assignments. The hooks above are
the ones that can be installed without changing how a page runs.

## Load it by hand (development)

`chrome://extensions` → Developer mode → *Load unpacked* → this directory. The
VM test (`tests/extension-bridge.test.js`) runs `sink-hook.js` in a fake DOM,
so the hook logic is checked without a browser.
