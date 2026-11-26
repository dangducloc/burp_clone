# ADR-3: better-sqlite3 with STRICT tables, blob files, and a migration runner

- Status: Accepted — recorded at the M1 storage rework
- Date: 2026-10-19

## Context

Flows must keep exact wire bytes ("raw bytes are truth"), be append-only once
finished, stay searchable (FTS) without dumping bodies into context, and be
written fast enough that a synchronous driver does not stall the event loop
(ADR-1). The v1 `schema.sql` (M0) stored whole messages as `req_raw`/`res_raw`
BLOBs with no type enforcement, no caps, and re-ran `CREATE TABLE IF NOT
EXISTS` on every open, which silently drifts from the real schema. PLAN.md
left the inline-vs-blob threshold "to be settled in M1 (proposed 64 KB)".

## Decision

Storage layout as implemented in `engine/store/migrations/001_init.sql`:

- **better-sqlite3 + STRICT tables.** A BLOB column rejects TEXT, so wire
  bytes can never be stored as a decoded string by accident.
- **Migration runner, not `CREATE IF NOT EXISTS`.** Numbered files
  (`engine/store/migrations/NNN_*.sql`) applied in one transaction each,
  tracked via `PRAGMA user_version`; re-applying an unknown database fails
  loudly by design.
- **Head/body split.** `req_head`/`res_head` store the head bytes; bodies are
  inline (≤ 256 KiB, enforced by CHECK) or referenced as
  `*_body_ref` — sha256 of a content-addressed blob file, capped at 16 MiB.
  Never both (CHECK). The inline threshold settles PLAN's open question at
  **256 KiB**, not the proposed 64 KiB: it matches the FTS truncation cap, so
  there is one number to reason about.
- **Truncation is recorded, not silent.** `*_body_truncated` = capture cap
  hit, `*_body_seen` = original byte count (paired by CHECK), so
  decompression-bomb / oversized-body handling is queryable.
- **Search** over `flow_text` (decoded, engine-truncated at 256 KiB/column)
  via external-content FTS5 (`unicode61`), kept in sync by triggers; the
  runner deletes `flow_text` explicitly in the same transaction as the flow.
- **Immutability and append-only are enforced by the database**, not only by
  the repo layer: a trigger freezes the wire record once the flow leaves
  `pending` (annotations stay editable), and `audit_log` blocks UPDATE/DELETE
  and carries no FK so the audit trail survives flow deletion.
- **`flow.port` allows 0** (target could not be resolved) and
  `conn_event.port` is nullable — the 400 path must be storable.

Deviations from PLAN.md's data model, deliberate: `req_raw`/`res_raw` →
head/body columns; `path` → `target` (path + query); `ts` → `ts_ms`; plus
`http_version`, `*_content_type`, and the truncation columns. Later
migrations add `browser_event`, `ws_message`, and `rule` with their
milestones (M7, M2, M5).

## Consequences

- The repo API is richer (`createFlow` takes a `StoredBody`; `finishFlow`
  takes head + body), and the proxy splits head/body before writing — the
  parser already exposes that boundary, so no new parsing.
- Blob files are orphans after `deleteFlows`; content addressing makes GC a
  later, trivial pass. There is no cross-file transaction: write the blob
  first, then the row that references it.
- `better-sqlite3` remains synchronous; all writes go through `BatchWriter`
  (transaction per flush), and large bodies never enter SQLite at all.
- Changing a CHECK or the freeze trigger's column list requires a new
  migration (table rebuild); growing vocabularies (`source`, `kind`,
  `action`) stay CHECK-free and are validated in the engine instead.

## Implementation notes (storage hardening)

Added once the storage layer was measured on a real project file (110 MB
file, ~3 MB of actual rows):

- **Durability.** `openDb` sets `synchronous = FULL` explicitly. A WAL
  database otherwise defaults to `NORMAL`, which can lose the last
  transactions when the machine loses power — the captured HTTP history is
  the tool's primary asset. `journal_size_limit` keeps the WAL from keeping
  its high-water mark after a checkpoint.
- **Graceful shutdown.** `bc serve` / `bc browser open` trap SIGINT/SIGTERM
  (`engine/bin/shutdown.js`): the batch writer is flushed, the proxy and the
  API are closed and the WAL is checkpointed. A hard kill used to leave tens
  of megabytes of un-checkpointed WAL behind.
- **WAL-safe restore.** `bc project restore` folds the target database's WAL
  into the file and removes the side files before installing the snapshot
  (`engine/project/restore.js`). Copying over a database that still had a
  WAL was silently reverted by SQLite's WAL replay — the restore reported
  success while the project kept its previous data.
- **GC pass.** The "later, trivial pass" above now exists:
  `bc project gc` deletes blob files no flow references and stale
  export/import temp files (`engine/store/blob_gc.js`). Exports and imports
  use a separate temp directory (`<dbdir>/tmp`) so a half-written snapshot
  never sits among the body files.
- **Maintenance.** `bc project compact` merges the FTS5 segments, checkpoints
  the WAL and rewrites the file without its free pages; the engine merges the
  search index at startup and checkpoints the WAL periodically. Without this
  the FTS b-tree alone grew to 16 MB for a few hundred flows.
- **Retention.** `bc project prune` deletes event rows that lost their flow
  (`ON DELETE SET NULL`) and are older than a cutoff. The audit log stays
  append-only — it is not pruned.
