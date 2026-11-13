# ADR-17: OAST is a listener with tokens, not a callback service we control

- Status: Accepted
- Date: 2026-11-12 (post-MVP backlog)

## Context

Some classes of bug (blind SSRF, blind command injection, XXE, out-of-band
deserialization) never show up in the response. The only signal is that the
*target* made a request somewhere we can watch. That is what an OAST
(Collaborator-style) endpoint is for.

The backlog asked for OAST, and the honest question in a local-first tool is:
what can it actually be? Burp's Collaborator works because PortSwigger owns a
public domain whose DNS answers for every subdomain. We have no such domain,
and inventing one is not a feature — it is a dependency on infrastructure the
project does not have.

## Decision

**An HTTP listener with unique tokens, advertised with the base URL it
actually has.**

- **A listener, never a sender.** `engine/tools/oast/server.js` answers *every*
  request with the same fixed `text/plain` body (`burpclone-oast\n`). Nothing
  about the request is reflected, echoed, redirected or executed: the listener
  must not be usable as a reflector, an open redirect or an XSS host by anyone
  who can reach its port.
- **Tokens.** `POST /v1/oast/payloads` mints `bc<16 hex>` (8 random bytes) and
  returns the full URL for the manager's base URL. The token is an
  unguessable label, not a secret.
- **Orphan callbacks are recorded.** A callback whose token matches nothing is
  still stored (`token_id` NULL) and marked `known: false` in the API: an
  unexplained callback is evidence, and silently dropping it would hide the
  most interesting case.
- **The base URL is a knob, not a guess.** Default `http://127.0.0.1:8085`.
  `BC_OAST_BASE_URL` (or `--oast-base-url`) is what you set when the target
  cannot reach `127.0.0.1` — a docker lab reaching the host
  (`http://host.docker.internal:8085`) or a remote box. The engine prints the
  URL it hands out, with that hint, on startup.
- **Everything recorded is untrusted network input**: bodies are read up to
  1 MiB, stored up to 64 KiB, and the true length plus a `truncated` flag ride
  along; headers are capped at 60 pairs and kept as pairs (a repeated header
  keeps both values).
- **Interactions come back over the bus and the API**: `oast` events feed the
  UI live, `GET /v1/oast/interactions?token=…` is what a script polls, and
  `DELETE /v1/oast/interactions` clears the list without touching payloads.
- **DB**: migration 013 (`oast_token`, `oast_interaction`).
- **Opt-in at startup**: `bc serve --oast-port` starts the listener; if the
  port is busy the engine says so and keeps proxying (OAST is evidence, not a
  prerequisite).

## Consequences

- On a local setup, OAST only sees callbacks from targets that can reach the
  listener — the lab containers via the host name, a local test server
  directly. That limitation is stated in the UI, in the demo's output and in
  the README, because a scanner that silently cannot work is worse than one
  that explains why.
- **DNS-only** out-of-band channels (a lookup that never makes an HTTP
  request) are not covered: that needs an authoritative name server and a
  domain. The interface leaves room for it — a callback is a row, whatever
  delivered it — but nothing here pretends to be a resolver.
- The listener binds to `127.0.0.1` by default; `--oast-host 0.0.0.0` is a
  deliberate act with a warning in the README, because an OAST port that is
  reachable from the network is a service someone else can also plant
  callbacks on (they land as orphan rows — visible, but noise).
- Verified by `tests/oast.test.js` (token extraction, URL generation, base-URL
  override, callback recording, orphan callbacks, header pairs, body cap,
  inert reply, clear semantics, REST surface) and
  `docs/demos/oast-verify.mjs` (8 checks), plus a live run: two callbacks
  recorded through a real engine, a third appearing in the package's UI
  without a reload, with the headers and body rendered for the selected one.
