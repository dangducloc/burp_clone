# ADR-27: Local REST/WS requires per-run credentials and browser origin checks

- Status: Accepted
- Date: 2026-12-15 (Phase 2, Stage 0)

## Context

The API listened only on `127.0.0.1`, but every route and `/v1/events` accepted
unauthenticated requests. Loopback prevents direct remote connections; it does
not stop a hostile web page from attempting cross-site WebSocket hijacking,
simple cross-origin actions, or DNS rebinding. Render iframes and project
downloads cannot attach an Authorization header, while the Vite development
proxy and the MV3 extension have different credential-provisioning constraints.

## Decision

- Every `createApiApp` run requires a 32-byte base64url bearer and a separate
  one-time browser bootstrap secret.
- Every `/v1` route requires that bearer or its host-only
  `HttpOnly; SameSite=Strict; Path=/v1` cookie. Static UI files stay token-free.
- Packaged `--open-ui` passes the one-time secret in the URL fragment. The UI
  removes it before any other request and exchanges it at `POST /v1/session`.
  The secret cannot bootstrap twice.
- Host must be loopback. Supplied browser Origins must match the request
  authority; cookie-authenticated mutations and WebSocket handshakes require a
  valid Origin. Non-browser bearer clients may omit Origin. Extension Origins
  require the bearer.
- Vite validates the original local Host and Origin before injecting the
  bearer for HTTP or WS, then rewrites Origin to the API authority. This avoids
  becoming a confused deputy for another local web app.
- Runtime discovery lives under `data/runtime/`, never in source control or
  logs. MV3 configuration pairs engine URL and credential and never combines a
  launcher credential with a different custom URL.
- API shutdown tracks TCP connections from the HTTP server's `connection`
  event so upgraded sockets cannot keep the process alive.

## Consequences

- Response previews, project downloads, and `/v1/events` keep their existing
  URLs and CSP; no query-token workaround is needed.
- Tests use explicit bearer injection. Real Host/Origin and WS checks use real
  sockets; no test-only authentication bypass exists.
- Hostile Host, Origin, missing, wrong, and replayed credentials fail closed
  with generic 401/403 responses.
- Loopback-only deployment remains the default. Exposing the API on another
  interface is not part of this decision and would need a separate threat
  review.

See `engine/api/auth.js`, `engine/api/runtime.js`, `ui/vite.config.ts`, and
`tests/api-auth.test.js`.
