# ADR-24: An MCP POC travels to the Repeater through the project database

- Status: Accepted
- Date: 2026-11-28

## Context

The MCP server (`bc mcp`) runs in its own process; the web UI (with the
Repeater) is served by another one (`bc serve`). The Repeater's tabs live in
the browser (React state + localStorage), so an MCP client cannot push a tab
into them the way the browser extension does over the in-process bus
(ADR-18) — that bus only exists inside the API process.

The engine has no server-side Repeater state, and ADR-14 wants MCP to be a
thin wrapper around the existing engine logic, not a second request path.

## Decision

**A proof-of-concept is parked in the project database (`repeater_poc`) and
the UI picks it up.**

- `save_poc_to_repeater` (MCP) and `POST /v1/repeater/pocs` (REST) call the
  same engine function, `parkRepeaterPoc()` in `engine/tools/repeater.js`.
- The parked bytes are the request head and body, byte-exact (ADR-2); a large
  body goes to the content-addressed blob store, like a flow body.
- The UI polls `POST /v1/repeater/pocs/claim` while the Repeater is open and
  opens one tab per POC. The claim marks the rows handed-off in the same
  transaction, so a POC lands in exactly one tab.
- Parking sends nothing. The operator presses Send in the Repeater, and that
  send goes through the shared sender like any other (ADR-9).
- The engine refuses a POC whose target is out of scope, and refuses a
  request it could not route. The rules live in the engine, not in the model
  (ADR-7).

## Alternatives rejected

- **HTTP from the MCP server to the API.** It needs the API's URL and port in
  the MCP configuration, and the POC is lost when the API is not running.
  The database is the substrate both processes already share.
- **A server-side Repeater with tabs in SQLite.** It would duplicate the
  Repeater's state (the UI owns the editing, the history and the local
  persistence) and grow a second request path.
- **Letting the POC bypass the scope check.** The Repeater would then offer
  a request the engine refuses to send anyway; refusing early keeps the
  rule in one place.

## Consequences

- An MCP client can prepare a probe and hand it to the operator without
  sending anything: the operator stays in the loop, but the agent can also
  prepare work while the UI is closed.
- The hand-off is asynchronous and poll-based (2 s while the Repeater is
  open). A live event would be nicer, but a POC parked while the UI was
  closed must survive anyway, so a queue is the right shape.
- The parked rows stay in the database after the hand-off (`claimed_at` is
  set), so the hand-off is auditable; `GET /v1/repeater/pocs` lists them.
- Verified by `tests/repeater-poc.test.js` and the MCP cases in
  `tests/mcp.test.js`.
