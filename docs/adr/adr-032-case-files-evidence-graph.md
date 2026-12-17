# ADR-32: Case Files preserve investigations without exposing raw secrets

- Status: Accepted
- Date: 2026-12-17 (Phase 2, Stage 3)

## Context

Passive findings and traffic were evidence, but no durable model linked a
baseline, proof, retest, operator verdict, and explicit flow lineage. A report
must reconstruct an investigation without shipping raw headers, cookies,
request/response bodies, or DOM values, and an AI client must not gain a new
way to send traffic.

## Decision

- Three durable concepts are added: `investigation`, polymorphic
  `evidence_link`, and `flow_relation`. Evidence may reference a flow, OAST
  interaction, DOM sink, passive finding, or Repeater POC with role
  `baseline`, `proof`, or `retest`. Polymorphic IDs are validated in the
  engine because SQLite cannot express five foreign keys in one column.
- Case lifecycle is enforced: draft → confirmed → retested → fixed, with
  reopened as the explicit path back into retest.
- A retest is always explicit. It goes through the shared `sendRaw()` path so
  scope, execution context, hooks, recording, and audit are unchanged. The
  resulting flow is attached as retest evidence and linked with
  `retest_of`; the operator verdict is stored on the investigation.
- REST and MCP share the case service. MCP adds `create_case`,
  `attach_evidence`, `get_case`, `record_retest`, and `export_case`; only
  `record_retest` sends traffic.
- Case Markdown is deterministic and metadata-only: status, roles,
  UTC timestamps, methods, targets, redirect parent, SHA-256 request/response
  hashes, truncation/fidelity flags, linked OAST/DOM/passive metadata, retest
  comparison counts, and the verdict. Raw bodies, credential headers, DOM
  values, and OAST headers are never exported.
- Snapshot format advances to **v2**. Case tables are mergeable, with all
  polymorphic evidence remapped through the same ID maps as their evidence
  tables. Missing evidence targets fail instead of silently detaching.
  v1 snapshots remain readable, with absent Case tables intentionally empty.

## Consequences

- A user or MCP client can reconstruct the same case from persisted evidence.
- An operator must send a retest explicitly; attaching evidence or exporting a
  report never mutates traffic.
- The snapshot merge contract now includes investigations and lineage, making
  Case Files portable before richer Stage 4 workflows build on them.
- `tests/cases.test.js`, `tests/cases-api.test.js`, `tests/mcp-cases.test.js`,
  `tests/project-snapshot-parity.test.js`, and
  `docs/demos/stage3-case-verify.mjs` cover service, REST, MCP, snapshot, and
  local demo paths.

See `engine/cases/`, migration 022, `engine/api/routes/cases.js`, and
`engine/api/mcp_tools_cases.js`.
