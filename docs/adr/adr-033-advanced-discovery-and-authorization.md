# ADR-33: Advanced discovery stays bounded and authorization replay stays explicit

- Status: Accepted
- Date: 2026-12-17 (Phase 2, Stage 4)

## Context

HTML regex crawling misses SPA API traffic, while clicking through an app can
mutate state or leave the engagement scope. Authorization checks also need
repeatable evidence, but replaying credentials or an authenticated baseline
must not leak secrets into listings, reports, or unrelated roles.

## Decision

### Browser-backed SPA discovery

- A dedicated headless Chromium/CDP session is launched only for an explicit
  discovery run. It never uses the operator's active browser tab.
- The session loads bounded same-origin documents, reads anchor hrefs, and
  lets the browser issue real XHR/fetch/resource requests. There are no
  clicks, no form submissions, and no Input events.
- CDP Fetch interception is armed for all request stages during discovery.
  Same-origin, in-scope requests are continued; out-of-scope requests and
  requests beyond the run budget are failed with `BlockedByClient`.
- Navigation pages and allowed resources share one execution context with a
  request budget, run id, audit entries, and cancellation signal. The browser
  session is closed in a `finally` block.
- Discovered proxy flows remain visible through History and Sitemap. When a
  case id is supplied, flow evidence is attached with the role `proof`.

### Authorization matrix

- One captured request is replayed once anonymously and once per explicitly
  named role. `Authorization`, `Proxy-Authorization`, `Cookie`, and
  `X-API-Key` are stripped before each run; role headers are then added.
- Role credentials are supplied only in the tool/REST call. Results, audit
  params, and evidence notes contain role names and flow ids, never header
  values.
- Matrix comparison uses status, response body length, and semantic body
  difference. Volatile response headers such as `Date` do not create
  divergence.
- Every send uses `sendRaw()` and one shared execution context. Scope is
  therefore engine-enforced and refused sends consume no budget.
- When a case id is supplied, only divergent flows are attached as `proof`
  evidence with the note `authz-matrix:<role>`.

## Consequences

- MCP gains `discover_spa` and `run_authz_matrix`; both fail closed without
  the required explicit target/budget or browser capability.
- Browser discovery cannot be used as an unattended crawler: page count,
  request count, timeout, scope, and cancellation bound every run.
- Authorization evidence is reproducible and secret-free, while the underlying
  captured flow bytes remain in the normal protected traffic store.
- `tests/discovery.test.js`, `tests/authz.test.js`, and
  `tests/advanced-tools.test.js` cover scope refusal, budget exhaustion,
  cancellation-safe session shutdown, credential redaction, divergence
  detection, and MCP behavior. The local real-Chromium SPA fixture demo is
  `docs/demos/stage4-advanced-verify.mjs`.

See `engine/discovery/spa.js`, `engine/authz/`, `engine/api/routes/authz.js`,
and `engine/api/routes/discovery.js`.
