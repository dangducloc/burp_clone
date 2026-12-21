# ADR-34: Single MCP surface — engine-hosted HTTP + the `bc mcp` stdio bridge

- Status: Accepted
- Date: 2026-12-21 (Phase 3, Stage 0.6 / Stage 4 catch-up record)

## Context

Phase 2 shipped `bc mcp` as a standalone stdio MCP server, while the engine
later grew its own HTTP surface. The ENG18 finding `BC-02` showed the two
surfaces silently diverged: standalone `bc mcp` lacked browser/discovery
tools and answered `discover_spa` with a `discovery-not-configured` string.
A client that launches `bc mcp` without a live engine got a smaller toolset
with no honest explanation, and browser-backed discovery could never work in
that process. Phase 3 added chain tools that only make sense inside the
engine (they own the execution context, write-ahead intent and audit).

## Decision

- **One tool list, one implementation, every transport.** The engine hosts
  the tool set over Streamable HTTP at `/v1/mcp` behind the ADR-27 local API
  trust boundary (loopback Host/Origin allowlist + per-run bearer credential;
  cookie auth is not an MCP path — no CSRF surface).
- **`bc mcp` is a stdio↔HTTP bridge**, not a second server: it discovers a
  live engine by runtime record (PID liveness + matching project db),
  selects by explicit `--port` when several run (`multiple-engines`),
  ignores stale records, and preserves sessions, auth, reconnect,
  cancellation and server→client requests including elicitation.
- **Standalone mode keeps the same tool list** and serves local non-send
  tools from the project DB; engine/send/chain tools answer a typed
  `capability-unavailable` error naming the prerequisite (I-31) — never an
  empty success, never a silent downgrade. Standalone never sends and never
  approves.
- The legacy `discovery-not-configured` string was replaced by the shared
  error schema. A per-mode all-tools guard fails CI when a tool lands
  without a test or a docs entry.

## Consequences

Clients get identical behavior in every launch mode; capability gaps are
typed and actionable instead of silent. The bridge adds one moving part
(discovery + credential rotation), covered by runtime-record liveness and
explicit errors. Approval and step resolution deliberately have NO MCP tool
(I-32) — they live in the UI/CLI operator surface (Stage 5).
