# ADR-31: Versioned snapshots preserve evidence without activating behavior

- Status: Accepted
- Date: 2026-12-16 (Phase 2, Stage 2.1)

## Context

Offline restore copied the complete SQLite database, but live merge copied only
flows and a small set of dependents. It discarded TLS details, annotations,
exchange IDs, WebSocket messages, HTTP/2 trailers, DOM sinks, OAST evidence,
Repeater POCs, standalone events, and behavior definitions. Snapshots had no
format version or declared merge policy, so older schemas failed accidentally
and future Case Files had no identity-remapping contract.

## Decision

- New exports carry `_export_manifest` with snapshot format **v1**, the source
  schema version, per-table policy, and missing blob references. A missing
  manifest means legacy **v0**; unsupported future versions fail explicitly.
- Offline restore remains a complete database restore, including Intruder and
  audit history. Transport tables are removed during installation.
- Live merge uses one flow-ID map for lineage and every dependent table. All
  portable evidence is preserved, including standalone browser, connection,
  DOM, and unknown-token OAST rows.
- Flow `exchange_id` is preserved when available and regenerated on collision.
  OAST token strings are preserved; a token collision reuses the live identity.
- Scope, Match & Replace, and hooks import **disabled**. Macros import their
  definitions with captured tokens and runtime status reset. Repeater POCs keep
  their hand-off state and never send during import.
- Intruder jobs/results and audit history remain session-local exclusions.
  `flow_fts` is derived and rebuilt by `flow_text` triggers.
- Missing tables and columns in v0 snapshots use migration-compatible defaults.
  A malformed v1 snapshot missing declared data fails rather than silently
  dropping evidence. Missing blob files are reported, never presented as a
  complete body export.
- The manifest reserves `investigation`, `evidence_link`, and `flow_relation`
  for Stage 3. Their implementation must extend the same independent-ID-map
  model before Case Files ships; reserved tables are not silently merged now.

## Consequences

- Export → merge now has semantic parity for every table declared portable,
  while export → offline restore retains its previous full-fidelity behavior.
- Imported traffic cannot gain scope, rewrite messages, fire webhooks, or reuse
  stale macro credentials until the operator explicitly enables or runs it.
- Re-import remains append-only for flows. Exchange IDs are regenerated on
  collision and OAST identities are reused without duplicating token rows.
- `tests/project-snapshot-parity.test.js` covers a golden project, legacy v0
  defaults, repeated-import collisions, intentional exclusions, future-format
  refusal, FTS rebuild, POC blob access, and offline restore semantics.

See `engine/project/snapshot_policy.js`, `snapshot_merge.js`,
`snapshot_merge_flows.js`, and `snapshot_merge_tables.js`.
