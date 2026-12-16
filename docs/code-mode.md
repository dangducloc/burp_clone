# Code mode for the MCP server

- Status: **Done** (2026-12-08) — shipped as `engine/api/code_mode/`; decision record: [ADR-26](./adr/adr-026-mcp-code-mode-sandbox.md).
- Depends on: ADR-7 (guards in the engine), ADR-9 (two-tier scope), ADR-14 (MCP is a thin wrapper), ADR-24/25 (MCP tool set).

## Context

The MCP server exposes ~28 discrete tools. A multi-step task means one JSON-RPC
round trip per step, and every intermediate result is paid for twice: once by
the server, once by the model's context window. Three shapes of task hurt the
most:

1. **Filter-then-act** — list flows, pick the ones with a form, mutate each,
   send each. Today that is 2N+1 tool calls with N result sets in context.
2. **Aggregate-then-decide** — passive-scan 200 flows, count findings by
   severity, send one request for the top hit. The model does the counting.
3. **Loop-until** — try values at an insertion point until one behaves
   differently. Today that is a hand-driven Intruder substitute, one call per
   iteration.

**Code mode** is the pattern where the model writes a small JavaScript program
instead: the program loops, filters and aggregates in a sandbox, and calls the
tools as plain async functions. One tool call (`run_code`) replaces dozens,
and intermediate results never enter the model's context.

The engine already has the hard part: every send goes through the shared
sender (`engine/pipeline/sender.js`), where the ADR-9 tier-2 scope block,
byte-exact recording and the audit log live. Code mode must add no second send
path and no new way to bypass those guards.

## Goal and non-goals

**Goal:** any MCP client can run model-written JavaScript that calls the same
tool set with the same engine-side guards, bounded by arithmetic budgets and
audited as one unit.

**Non-goals:**

- No general scripting surface for users (no Burp Jython equivalent).
- No npm/node module access in the sandbox — the facade is the whole world.
- No streaming/progress notifications in v1; the result comes back at the end.
- No change to the REST API or the existing 25 MCP tools; code mode adds two
  tools, for 27 in total.

## Decision (summary)

`run_code` is one more MCP tool. It hands the script to a **short-lived child
process that runs a bare `node:vm` sandbox** and owns no engine state. Every
`bc.<tool_name>(args)` call in the sandbox round-trips over newline-delimited
JSON IPC to the parent, which executes the **real registered tool handler**
through a mirror MCP server instance and enforces the budgets. The parent
kills the child on timeout, caps the output, and writes one `mcp-run-code`
audit entry per run. Each send inside the code already writes its own
`mcp-send` entry.

Parent = engine + guards. Child = dumb VM. The child never sees the database,
sockets, or the filesystem.

```
MCP client ──stdio── bc mcp (parent)
                       │  registerTool("run_code")
                       ▼
                    spawn node --permission --disallow-code-generation-from-strings
                               engine/api/code_mode/child.js        (no fs, no
                       │                                              child proc,
                       │ ndjson over stdin/stdout                     no workers)
                       ▼
                    sandbox: vm.runInNewContext(script, { bc, console, … })
                       │  bc.list_flows({...})  →  {"id":1,"tool":"list_flows","args":{…}}
                       ▼
                    parent: budget check → mirror McpServer (InMemoryTransport pair)
                            → same handler → same sender/scope/audit
                       │  {"id":1,"result":{…}}
                       ▼
                    child continues; final { result, logs, stats } → tool result
```

## The facade API

**Flat, 1:1 with tool names.** The sandbox global is `bc`, an object whose
async methods are exactly the registered tool names:

```js
// crawl, then passive-scan only the flows the crawl produced
const crawl = await bc.crawl_target({ target_url: "http://127.0.0.1:3000/", max_pages: 20 });
const flows = await bc.list_flows({ limit: 50 });
const ids = flows.filter((f) => f.host === "127.0.0.1").map((f) => f.id);
const scan = await bc.run_passive_scan({ ids: ids.slice(0, 100) });
return { crawled: crawl.crawled, scanned: scan.scanned,
         hit: scan.results.filter((r) => r.findings.length > 0) };
```

Result unwrapping: a tool result is `{ content: [{ type: "text", text }] }`
with JSON text on success and plain text + `isError: true` on failure. The
facade returns `{ ok, data?, error? }` — `data` is the parsed JSON (or the raw
string when it is not JSON), `ok` is `!isError`. It does **not** throw on
tool-level failure: a pentest loop wants to branch on failures, not unwind.

A flat namespace is a rejected-alternative trade: grouping (`bc.flows.list`)
reads nicer but invents a second vocabulary that can drift from the tool
names, the docs, and the all-tools test guard. Flat names keep all four
mechanically identical.

### `get_code_api`

A companion read-only tool returns the facade documentation as text: one
entry per tool — name, one-line description (from the zod `.describe()`),
argument names and types — generated at runtime from the mirror server's
`tools/list` output and cached. The model fetches it once per session instead
of carrying 28 tool schemas in context. A test asserts every registered tool
appears in the generated doc.

## Budgets (arithmetic, not attention)

| Budget | Default | CLI flag | Rationale |
| --- | --- | --- | --- |
| Wall clock per run | 30 s, hard max 120 s | `--code-timeout-ms` | runaway `while(true)` is killed by the parent (`SIGKILL`), never blocks the event loop (ADR-1) |
| Actual network requests per run | 20, `0` disables all sends, including crawl | `--code-max-sends` | charged in the shared sender; every redirect hop counts separately |
| Tool calls per run | 500 | `--code-max-tool-calls` | bounds loops that only read |
| Aggregate facade tool results and returned result | 64 KiB each | `--code-max-output-bytes` | parent refuses tool data beyond the aggregate cap and truncates only the final return preview |
| Console logs | 16 KiB | `--code-max-log-bytes` | keeps diagnostic output bounded independently of the result |

Exceeded budgets do not kill the run silently: the parent stops executing
further network sends, returns the partial result with `stats.cut: true` and
the reason. The shared sender charges every actual request, including crawl
attempts and each redirect hop. Wire-level volume is additionally bounded by
each tool's own caps (`crawl_target` ≤ 100 attempts, `list_flows` limits,
4 MiB request bodies). Timeout aborts in-flight engine work and waits for its
terminal cleanup before the run returns.

## The child process

```
node --permission --disallow-code-generation-from-strings --max-old-space-size=256
     engine/api/code_mode/child.js
env: {} (empty), cwd: fresh temp dir, windowsHide: true
```

- `--permission` (Node 24 permission model) denies fs read/write, child
  processes and worker threads at the **process** level. An escaped script is
  still denied the filesystem. Verify the exact flags on the pinned Node; the
  flag set is asserted in a test.
- `--disallow-code-generation-from-strings` makes `eval`/`new Function` throw,
  which closes the classic `(function(){}).constructor("…")` vm-escape trick.
- The child process runs only `child.js`: it builds a `vm` context whose
  globals are `bc` (the IPC stub), a capped `console`, `JSON`, `Math`,
  `URL`, `TextEncoder/Decoder`, `Buffer` — nothing else. No `process`, no
  `require`, no `import()`, no timers beyond a run-scoped fake `setTimeout`
  backed by the parent's clock? (v1: no timers at all — `await` on facade
  calls is the only blocking need.)
- IPC is newline-delimited JSON on stdin/stdout, the same transport shape the
  MCP server itself uses; diagnostics go to stderr and are discarded after
  the run. Every message carries a sequence id; unknown ids and oversized
  lines (1 MiB) kill the child.
- A `run_code` while another is running is rejected with "a code run is in
  progress" — one sandbox at a time keeps the budgets unambiguous.

### Executing the calls: the mirror server, not a refactor

The parent answers a facade call by asking a **second `McpServer` instance**
(the same `createMcpServer({ db, blobStore })`) over an
`InMemoryTransport.createLinkedPair()`, sending a normal `tools/call`. This is
the same pattern `tests/mcp-all-tools.test.js` already uses, and it buys the
strongest property in this design with zero refactoring:

> Code mode gets exactly the registered tool set with exactly the registered
> guards, by construction. A new tool (or a guard added inside a handler)
> is automatically available — and automatically enforced — in code mode.

Each run also carries an engine-owned execution context through the mirror:
run ID, actual-request budget, actor and `AbortSignal`. It travels out of band,
so script arguments cannot raise it. Every network-capable tool uses that same
context; there is no crawl or redirect side channel around `max_sends`.

Cost: one extra registration at startup and JSON round trips per call
(µs over an in-memory pipe, against network round trips that were milliseconds
anyway).

## Threat model

What the sandbox defends, in layers:

1. **The engine guards are not bypassable from code.** There is no send path
   in the child; `bc.actions…send` is answered by the parent's real handler.
   An out-of-scope send inside a script is refused by ADR-9 exactly like any
   MCP send, is audited, and does not spend the send budget.
2. **Filesystem / process access.** Denied by the permission model even if the
   vm is escaped.
3. **Eval-based vm escapes.** Largely closed by
   `--disallow-code-generation-from-strings` + a context without
   `process`/`require`. `node:vm` is still **not a security boundary** (Node
   docs are explicit); the design treats a determined escape as possible.
4. **What remains after a successful escape:** compute, plus whatever the
   parent already sent back as tool results, plus **raw network** — the
   permission model does not cover sockets today. The escapee could exfiltrate
   data it holds. Mitigations, honestly stated:
   - the script is visible to the operator before the client approves it —
     **the code is the confirmation card**;
   - the run (script sha256, budgets, call count) and every send are audited;
   - the child holds no credentials (empty env), no db, no sockets;
   - the exposed data is already available to the model, so code mode adds no
     new data access — it only changes the execution model.

Consequence: code mode is offered with the same client-side approval surface
as `send_request`, never silently enabled past a client's tool-approval UX.
This paragraph is the seed of the ADR's "known gaps" section.

## Failure modes

| Failure | Behaviour |
| --- | --- |
| Child fails to spawn (node/flags) | tool error result, nothing audited as a run |
| Script throws | error message returned as `error`, logs kept |
| Wall clock exceeded | `SIGKILL`, partial logs + `stats.cut: true`, reason `timeout` |
| Output/log cap | value truncated with a cut note, run continues |
| Child writes garbage to stdout | run aborted, error result |
| Parent shuts down mid-run | child killed on exit; nothing lingers |

## Files (all under `engine/api/code_mode/`, each < 400 lines)

| File | Contents |
| --- | --- |
| `index.js` | barrel: `registerCodeModeTools` |
| `register.js` | `run_code` + `get_code_api` registration, busy-reject, audit entry |
| `runtime.js` | child spawn/kill, ndjson IPC, budgets, stats assembly |
| `mirror.js` | the per-server mirror client: a second `McpServer` (no code-mode tools) over `InMemoryTransport`, so every `bc.*` call is a real `tools/call` |
| `facade_doc.js` | generate + cache the API doc from `tools/list` |
| `child.js` | the vm bootstrap: context globals, the `bc` stub |

`tests/mcp-all-tools.test.js` (expected list), `docs/demos/mcp-tools-verify.mjs`
(stdio sweep) and the tool table in `docs/mcp.md` all gain the two new tools —
the existing guards enforce that all three stay in sync.

## Testing plan

- **Budgets:** send-cap stops a loop mid-way (budget not fully spent), wall
  clock kills a `while(true)`, output cap truncates, tool-call cap fires.
- **Sandbox:** `process`, `require`, `import()`, `eval`, fs access each fail;
  `--permission` denial asserted by attempting a write inside a script.
- **Scope (mirrors `tests/adversarial/injection.test.js`):** a script that
  reads a poisoned flow body and tries `bc.send_request` to an out-of-scope
  host is refused by the engine, audited, and the send budget is intact.
- **Facade parity:** for a sample of tools, direct call and `bc.*` call return
  identical JSON.
- **Doc guard:** `get_code_api` output mentions every registered tool.
- **Demos:** `docs/demos/code-mode-lab-verify.mjs` — behavior over the real
  stdio transport against a live lab (crawl → list → scan → aggregate in one
  script, send budget hit, out-of-scope send refused, sandbox probes fail) —
  and `docs/demos/code-mode-exploit-labs.mjs` — exploit chains (Juice Shop
  login SQLi → JWT → decoder → authenticated API), one `run_code` each.

## Done when

1. `run_code` executes a crawl→filter→scan script in one call against the lab
   and returns the aggregate.
2. Every budget is enforced by arithmetic and proven by a test.
3. Sandbox-escape probes fail; the permission model is verified on the pinned
   Node and asserted by test.
4. An out-of-scope send from inside code is refused + audited exactly like any
   other MCP send.
5. Every run leaves one `mcp-run-code` audit entry (code sha256, budgets,
   call/send counts) and sends keep their own `mcp-send` entries.
6. `docs/mcp.md` documents both tools; the all-tools guard and stdio sweep
   pass.

Estimate: ~1 week (fits the post-MVP sizing; ADR-26 written at completion).
