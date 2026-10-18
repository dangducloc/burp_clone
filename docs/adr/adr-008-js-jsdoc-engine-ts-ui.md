# ADR-8: JS + JSDoc for the engine, TypeScript for the UI only

- Status: Accepted — recorded at M0 completion
- Date: 2026-10-19

## Context

The engine was requested in plain JavaScript, but an API-as-contract project still wants static checking — type errors in the engine's API layer would break every client. A separate build step for the engine would slow iteration.

## Decision

`engine/` and `agent/` are plain JS ESM with JSDoc type annotations, checked by `tsc --noEmit` with `strict: true` and `checkJs: true` in CI (`pnpm typecheck`, tsconfig at the workspace root). `ui/` is TypeScript (React + Vite) with its own tsconfig, excluded from the root one.

Proven during M0: strict `checkJs` passes over the store layer (`repo.js`, `batch_writer.js`) with full row typedefs (`FlowRow`, `AuditRow`, `ConnEventRow`, `ScopeRuleRow`) and typed test assertions.

## Consequences

- No build step for the engine; types are enforced everywhere it matters, including tests.
- JSDoc is more verbose than TS syntax for complex types — accepted; keep types simple at module boundaries.
- Strict mode requires annotating every function parameter and casting `unknown` results from better-sqlite3 (`/** @type {X} */ (...)`); CI fails on drift, so annotations stay complete.
- Value casts must be applied to arrays/objects, not callback parameters, to satisfy contravariance.
