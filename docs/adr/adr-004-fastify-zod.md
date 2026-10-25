# ADR-4: Fastify + zod as the single schema source for the engine API

- Status: Accepted
- Date: 2026-10-25 (decided at plan v4; shipped with M4, formalized late)

## Context

The engine must expose an HTTP API that four different clients consume
(React UI, chat agent, CLI, future MCP server) and every one of them can
send garbage. The API surface (routes, query params, bodies) needed a
framework with low ceremony, first-class schema validation, and a path to
generated docs — without pulling a heavy meta-framework into an engine
that is deliberately plain JS + JSDoc (ADR-8).

Options considered:

1. Express + manual validation. Rejected: hand-written `if (!typeof x)
   return 400` blocks rot fast, duplicate the types, and test poorly.
2. tRPC / full TS RPC layer. Rejected: couples the engine to the UI's
   TypeScript world and fights ADR-8; also leaves the agent/CLI without
   a plain HTTP contract.
3. Fastify + zod, zod as the single source of truth. Chosen at plan v4.

## Decision

The engine API is Fastify (`engine/api/rest.js`, WebSocket events via
`@fastify/websocket`). Every request body and query is parsed with a
`z` schema declared next to its route; handlers only ever see validated,
coerced data and reply `400 {error: "invalid-request"}` (plus a message
where the caller can act on it) when `safeParse` fails. The same schema
objects are the intended source for OpenAPI docs and, later, the AI
tool schemas in the agent phase — one definition, three consumers.
Per-route zod is used (`.safeParse` inside handlers) rather than a
Fastify JSON-schema transform: the schemas stay plain zod objects that
other layers can import and reuse.

## Consequences

- Validation and documentation never drift apart, and the agent phase
  inherits typed tool schemas for free.
- Adding a route means writing its zod schema first — slightly more
  upfront code than bare handlers, paid back the first time a bad
  payload arrives.
- `fastify` v5's built-in JSON-schema validation is effectively unused
  (zod runs first); accepted as the cost of one portable schema layer.
- zod v4's `z.url()`/`z.coerce` cover query-string ergonomics; anything
  richer (HAR) stays lenient at the schema edge and strict in the
  importer, since HAR files in the wild are untrusted and malformed
  (ADR-2 mindset: tolerate, never crash).
