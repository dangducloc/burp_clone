# ADR-26: MCP code mode — a sandboxed `run_code` facade over the same tools

- Status: Accepted
- Date: 2026-12-08 (design in [docs/code-mode.md](../code-mode.md), shipped with `engine/api/code_mode/`)

## Context

The MCP tool set is 25 discrete tools. Multi-step work — list flows, filter,
mutate each, send each — costs one JSON-RPC round trip per step and pays for
every intermediate result twice: on the wire and in the model's context
window. The "code mode" pattern (model writes a small program that calls the
tools as functions) fixes both, but it introduces a new execution surface for
model-written code, which this project's threat model treats as hostile
(ADR-7: everything the agent reads is attacker-written).

Options considered:

1. **Client-side code mode only** (the client's sandbox calls the tools over
   JSON-RPC). Rejected as the whole answer: only clients that ship a sandbox
   get it, and the engine cannot budget a script it never sees.
2. **Run the model's code in the server process** (`node:vm` in-process, or a
   worker thread). Rejected: `node:vm` is explicitly not a security boundary;
   an escape in-process reaches the database handle, sockets and the engine's
   own privileges.
3. **A throwaway child process that owns no engine state** — the script's
   only power is asking the parent to run real tools, and the parent keeps
   every budget. Chosen.

## Decision

`run_code` is one more MCP tool. The script runs in a child process spawned
with `--permission` (no fs, no child processes, no worker threads even if the
vm is escaped) and `--disallow-code-generation-from-strings`, plus a vm
context created with `codeGeneration: { strings: false }` — the process flag
does not propagate to a fresh realm, so both are needed. The sandbox global
`bc` is a Proxy: every `bc.<tool>(args)` becomes a newline-delimited JSON
round trip to the parent.

The parent answers each call through a **mirror `McpServer`** (a second
`createMcpServer({ withCodeMode: false })` over an `InMemoryTransport` pair —
the pattern the all-tools test already uses). Every facade call is therefore
a real `tools/call`: the shared sender, the ADR-9 scope block, flow recording
and the audit trail apply unchanged, and a tool registered later is
automatically available to scripts — by construction, not by a second API
layer. Budgets (wall clock 30 s, sends 20, tool calls 500, output 64 KiB,
logs 16 KiB — CLI-tightenable) are arithmetic in the parent; a refused send
costs nothing. Every run writes one `mcp-run-code` audit entry with the
script's sha256.

The facade is flat, 1:1 with tool names, and returns `{ ok, data?, error? }`
without throwing on tool-level failure — a pentest loop branches on failures
instead of unwinding.

## Rejected alternatives

- **A second, code-shaped API** (`bc.flows.list`) — prettier, but invents a
  vocabulary that drifts from the tool names, the docs and the all-tools
  guard. Flat names keep all four mechanically identical.
- **Budget enforcement inside the child** — the child is untrusted; its
  counters are advisory. Only the parent's counts bind.
- **Streaming console output via MCP progress notifications** — deferred; the
  capped log array at completion covers the real need.

## Consequences

- Crawl → filter → scan → aggregate runs in one call and never enters the
  model's context between steps. `get_code_api` serves the generated facade
  doc, so 28 tool schemas do not have to live in context either.
- Known gaps, stated honestly: `node:vm` is not a security boundary, and the
  Node permission model does not cover raw network. A determined escape could
  exfiltrate whatever the run already returned, over a socket the sandbox
  itself never granted. Mitigations: the script is the confirmation card
  (visible before the client approves), the child holds no secrets (empty
  env, no db, no sockets), and the audit log reconstructs the run.
- The mirror doubles tool registration at startup (trivial) and adds one
  in-memory JSON round trip per facade call (µs, against network round trips
  that were milliseconds).
- One sandbox at a time per server: a second `run_code` is refused until the
  first finishes, keeping budgets unambiguous.
- `bc serve`/`bc mcp` gain `--code-*` flags; the defaults match the chat
  write budget (20) and the engine's existing 64 KiB body cap.
