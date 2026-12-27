# ADR-41: Extension runtime containment and the read-class invocation limit

- Status: Accepted
- Date: 2026-12-28
- Companion: [ADR-40](./adr-040-extension-registry-and-operator-gate.md)
  (registry + operator gate); this ADR covers how an installed extension
  executes.

## Context

Phase 4.1 needed an execution model for `invoke_extension`. The codebase
already has one bounded child-process model — code mode (ADR-26) — whose
containment is explicitly **residual risk + parent controls**, not an OS
boundary: `node:vm` is not a sandbox, Node's permission model does not
cover raw network access, and the parent owns the sender, budgets, and
audit. Reusing it was the obvious move; the open questions were (a) what
the manifest enforces at the facade, (b) how the contract gate (ADR-38)
applies to a tool that is not a chain step, and (c) whether extensions
could write conclusions.

## Decision

1. **One sandbox, two authority layers.** The extension runs in the
   `run_code` child (`engine/api/code_mode/runtime.js`, same protocol,
   same process flags). The extension adds the manifest on top: the
   facade refuses undeclared tools before dispatch, and manifest budgets
   only lower the parent caps.
2. **Read class is enforced by method inspection.** A `read`-class
   extension may only cause safe methods (GET/HEAD/OPTIONS); the mediator
   parses `send_request` request bytes and refuses anything else
   pre-dispatch — no socket, no budget charge. `crawl_target` is GET-only
   by construction; `record_retest`, `run_authz_matrix`, and `run_chain`
   are refused outright for extensions.
3. **Write/probe classes do not invoke in Phase 4.1.** The chain is the
   only contract-gated send surface (ADR-38); threading a second gated
   send path through the extension mediator would duplicate the chain's
   write-ahead intent protocol outside its audited home — exactly the
   "second send authority" ADR-7 warns against. A write/probe manifest
   therefore refuses invocation with a typed error naming the planned
   contract-gated chain step. The refusal is the invariant: no extension
   invocation exists outside a contract because no such invocation exists.
4. **Extensions produce evidence, never verdicts.** Invocations store a
   redacted `extension_run` record and may attach it to a case as
   `proof`; no extension path can write `verdict` or `verdict_source`.
   Deterministic rules and operator overrides remain the only routes to
   `confirmed`/`fixed` (Phase 3 conclusion semantics).
5. **The mirror never carries `invoke_extension`.** A child that could
   spawn children would break the one-run budget model.
6. Egress redaction applies to the result, error, and logs, and the
   stored run record is redacted at write time — the record is what a
   snapshot may carry, so it is built clean once.

## Consequences

- Phase 4.1 ships real value (read-class helpers: samplers, replay
  probes, aggregators) while the write/probe path waits for the chain
  integration where budgets and approval already live. When that lands,
  the mediator's method inspection is replaced by `gateRequest` against
  the run's contract, and the typed refusal becomes a capability note.
- The runtime inherits code mode's honest limits: not an OS boundary;
  wall-clock kill, terminal-state wait, and parent-side accounting are
  the controls. `docs/extensions.md` says so in the same words ADR-26
  uses for `run_code`.
- One child at a time per MCP server keeps budgets unambiguous, matching
  code mode's `busy` model.
