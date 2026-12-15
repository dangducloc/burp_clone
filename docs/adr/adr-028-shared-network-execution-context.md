# ADR-28: Shared execution context owns network budget, audit, and cancellation

- Status: Accepted
- Date: 2026-12-15 (Phase 2, Stage 0)

## Context

Code mode counted only facade calls named `send_request`. `crawl_target` could
therefore emit traffic even with `max_sends = 0`, and failed crawl attempts did
not count toward `max_pages`. Direct MCP sends wrote `mcp-send`, but crawl did
not produce equivalent per-request audit entries. Killing the sandbox child on
timeout also left mirror tool calls running in the parent.

## Decision

An engine-owned execution context carries actor, source, run ID, remaining
network budget, actual request count, and `AbortSignal`. MCP mirror calls
propagate it with `AsyncLocalStorage`; it is never accepted from script input.

The shared sender resolves that context once per `sendRaw()` chain. After scope
succeeds and before opening a socket, `sendOne()` charges one actual request.
Every redirect hop is charged independently. Out-of-scope and pre-aborted sends
spend nothing. A budget refusal opens no socket and is audited.

Every request that reaches the network gets a terminal flow and a uniform
`network-request` audit entry with run ID and result. Existing tool summaries
(`mcp-send`, `macro-run`) remain separate. `crawl_target.max_pages` now bounds
successful plus failed attempts.

Code-mode timeout stops new facade calls, aborts the execution context, kills
the child, and waits for in-flight calls to settle before returning. Its
`stats.send_calls` means actual network requests, not direct-send tool calls.

## Consequences

- `max_sends = 0` blocks both direct sends and crawl; there is no tool-name or
  redirect side channel around the budget.
- REST, Repeater, Macros, Intruder, MCP, and code mode share the same accounting
  rather than depending on wrappers to remember it.
- Every origin hit is reconstructable from flow plus request audit, while raw
  request bytes and credentials stay out of audit params.
- Existing flag names remain compatible even though `max_sends` now means
  actual network requests.
- Shutdown tests cover terminal `aborted` flow state and prove no later send
  occurs after a code run returns.

See `engine/pipeline/execution.js`, `engine/pipeline/send_one.js`,
`engine/api/code_mode/`, and `tests/code-mode.test.js`.
