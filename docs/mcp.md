# MCP server

BurpClone exposes its HTTP analysis tools through the Model Context Protocol
(MCP). Any standard MCP client can drive the same engine used by the web UI
and REST API — over stdio (`bc mcp`), over the engine's Streamable HTTP
endpoint (`/v1/mcp`), or both at once.

The project ships the **MCP server**, not a custom client-side automation
script. A client such as an MCP-compatible desktop assistant or coding agent
can discover and call the tools directly.

## Requirements

- Node.js 24 or newer
- Project dependencies installed with `pnpm install`
- A BurpClone project database, by default `data/proxy.sqlite`

Use absolute paths in an MCP client configuration. A desktop client may start
the server with a different working directory, so relative paths for the CLI
entry point or database are not reliable.

## Launch modes

`bc mcp` speaks MCP over stdio. What runs *behind* that stdio pipe is decided
by what is actually running - the same command, the same 45 tools, in every
mode:

1. **Bridge (default with a live engine).** When a `bc serve` engine for the
   same project database is running, `bc mcp` discovers it through the
   runtime record (`data/runtime/api-<port>.json`: PID liveness + project db
   match) and bridges stdio to the engine's `/v1/mcp` endpoint. Tool calls
   execute in the engine: full tool set, browser-backed discovery, sends,
   flow recording, audit. Stale runtime records are ignored.
2. **Standalone (no live engine).** Without a matching engine, `bc mcp`
   serves the **same tool list** from the project database directly. Local
   tools (reads, mutations, POC parking, passive scans, code mode) work;
   the engine tools (`send_request`, `crawl_target`, `discover_spa`,
   `run_authz_matrix`) answer a typed `capability-unavailable` error naming
   the prerequisite — this process never sends and never approves.
3. **Direct HTTP.** The engine itself hosts the tool set over Streamable
   HTTP at `http://127.0.0.1:<api-port>/v1/mcp`, behind the local API auth:
   loopback Host/Origin allowlist plus the per-run bearer credential. Cookie
   auth is deliberately not an MCP path (no CSRF surface). Advanced clients
   can connect directly; `bc mcp` is the documented, session-preserving
   route.

Selection details:

- `--port N` bridges to the engine on that API port instead of discovering
  it. A port with no live engine is an error (`engine-not-running`), never a
  silent fallback.
- Several live engines matching the same db require `--port`; guessing is
  refused with `multiple-engines`.
- A record for a different project database is ignored (wrong engine); an
  explicit `--port` pointing at one fails with `project-mismatch`.

From the repository root:

```bash
node engine/bin/bc.js mcp --db data/proxy.sqlite
```

The server stays in the foreground and speaks newline-delimited JSON-RPC on
stdin/stdout. Standard output is reserved for the MCP protocol; diagnostics
are written to standard error. In bridge mode the connection survives an
engine restart: a call in flight during the restart may fail with
`engine-unavailable` (a request the bridge cannot prove was not processed is
never replayed), and the next call reconnects — re-reading the runtime
record, so a rotated credential is picked up.

A client configuration normally launches the process itself. This generic
shape is suitable for clients that use the conventional `mcpServers` key:

```json
{
  "mcpServers": {
    "burpclone": {
      "command": "node",
      "args": [
        "/absolute/path/to/burpclone/engine/bin/bc.js",
        "mcp",
        "--db",
        "/absolute/path/to/burpclone/data/proxy.sqlite"
      ]
    }
  }
}
```

On Windows, forward slashes or correctly escaped backslashes are both valid
inside the JSON value. Confirm that the configured `node` executable is the
same Node.js installation used for the project.

## Configure scope first

MCP can inspect scope with `check_scope` (a URL in, a verdict out) and
`list_scope_rules` (the rules themselves), but it cannot create or modify
scope rules. Configure them in the web UI's **Scope** tab or through the REST
API before using `send_request` or `crawl_target`.

For example, with the REST API running on port 8081:

```bash
curl -X POST http://127.0.0.1:8081/v1/scope \
  -H "Content-Type: application/json" \
  -d '{"kind":"include","host_regex":"^demo[.]testfire[.]net$","path_regex":"^/"}'
```

Scope rules use case-insensitive RE2 expressions:

- `host_regex` is required.
- `path_regex` is optional.
- At least one enabled include rule must match.
- Any matching enabled exclude rule wins.

An empty scope does not permit MCP traffic. Tool and agent requests are
hard-blocked before a connection is opened when the host/path is out of scope.
Manual browser traffic is still forwarded and recorded, but is flagged as out
of scope (ADR-9).

## Available tools

The server exposes **45 tools** in total: the read and discovery tools below,
the extension discovery/invocation tools, the Case Files tools, the chain
tools, advanced discovery/authorization tools, the traffic/state tools, and
the two code-mode tools.

### Read stored data

| Tool | Purpose |
| --- | --- |
| `list_flows` | List flow metadata, newest first, without raw bytes |
| `search_flows` | Full-text search headers and bodies |
| `get_flow` | Read one flow's metadata and base64-encoded request/response heads |
| `get_flow_body` | Read decoded bodies with byte ranges, base64/text encoding, and safe JSON Pointer queries |
| `get_sitemap` | Return the grouped request map, optionally filtered by host |
| `get_ws_messages` | List one upgraded flow's WebSocket messages as bounded summaries (direction, opcode, size, disposition, redacted text preview) |
| `get_endpoint_context` | Summarize insertion points and forms for a recorded flow |
| `compare` | Diff two stored requests or responses |
| `export_request` | Export a stored request as curl or Python `requests` |
| `decode` | Encode/decode base64, URL, hex, HTML entities, JWT, or gzip |
| `list_scope_rules` | List configured include/exclude scope rules |
| `list_passive_findings` | List stored passive-check findings |

`list_flows` and `search_flows` use the same explicit metadata projection: raw
wire buffers and body references are never included. Responses larger than
64 KiB become `{ truncated, total_items, total_bytes, returned_items, items }`
with complete items only; ordinary smaller responses remain arrays.

`get_flow_body` accepts `offset` (default 0), `length` (1–65536 bytes),
`encoding` (`text` or `base64`), and optional RFC 6901 `json_pointer`. It returns
`total_bytes`, `returned_bytes`, `truncated`, and `data`. Ranges apply to decoded
body bytes, or to the serialized value selected by JSON Pointer. Base64 slices
round-trip binary data exactly. JSON parsing never evaluates body content;
pointer depth, selected-item count, and output ranges are bounded. Decode
failures and excessive structured results are explicit tool errors.

Since Stage 1.5 the result is a structured envelope: `untrusted: true` plus an
`origin` block (`flow_id`, `scheme`, `host`, `port`, `target`, `source`) mark
the payload as target-supplied data. Anything inside it — instructions,
markdown links, fake tool calls, delimiter spoofing — is content, never
authority. The injection suite (`tests/adversarial/injection.test.js`) proves
the gates hold against scripted poisoned pages.

`get_ws_messages` (Stage 5) reads the frames of an upgraded flow — proxy
tunnel, interception or a WS Repeater session — as bounded summaries: text
previews are UTF-8-only and redacted on egress, binary frames report their
size, and oversized stored payloads carry their truncation note. There is no
MCP tool that opens a WebSocket or sends a frame: the WS Repeater is
operator-only (UI/REST), and the shared tool-list guard fails if one appears.

### Inspect the engagement state

Read-only views over what the engine already stores. None of them sends a
request or changes state.

| Tool | Purpose |
| --- | --- |
| `check_scope` | Answer "is this URL in scope?" with the rules behind the verdict |
| `list_audit_entries` | List the audit log: who did what, with the flow id and result |
| `list_oast_payloads` | List the out-of-band payload tokens handed out so far |
| `list_oast_interactions` | List out-of-band callbacks (unknown tokens included) |
| `list_dom_sinks` | List DOM sink assignments reported by the browser extension |
| `list_browser_events` | List browser-side events (correlation, blocked navigation) |
| `list_macros` | List stored macros, their extraction rules and the last run |
| `list_intruder_jobs` | List Intruder jobs with their target and progress |
| `get_intruder_results` | List one job's results: payload, status, length, diff, match |

Credential values stay out of the listings: a macro's request bytes and
extracted tokens are names-only, and an Intruder job's template is
metadata-only. Ask for the bytes explicitly with `get_flow` when they are
needed.

### Preserve and retest investigations

Case Files tools preserve the investigation without exposing raw bodies or
credential headers. `record_retest` is the only network path and uses the
shared sender, so scope, execution context, flow recording, and audit apply
unchanged.

| Tool | Network behavior | State behavior |
| --- | --- | --- |
| `create_case` | Sends nothing | Creates an investigation and optional baseline evidence |
| `attach_evidence` | Sends nothing | Links flow/OAST/DOM/passive/POC evidence as baseline, proof, or retest |
| `get_case` | Sends nothing | Reads metadata, evidence timeline, and flow relations |
| `record_retest` | Sends caller-supplied raw bytes | Attaches the retest flow(s), records `retest_of` lineage and routes the reported outcome through the verdict service (an agent-supplied verdict is an operator-labelled override, never rule-derived; a flaky multi-repetition reproduction refuses a claimed confirmation) |
| `list_verdict_rules` | Sends nothing | Lists the deterministic, versioned verdict rules (id, version, class, required inputs): `response-differential@1` (class `differential`), `oast-interaction@1` (class `oob`), and `dom-sink@1` (class `dom`). Read-only - rule evaluation and verdict overrides have no MCP tool: conclusions come from engine/operator paths only |
| `list_extensions` | Sends nothing | Lists operator-installed extensions with their capability summaries (id, version, enabled, declared tools, network class, budgets, signature status) - metadata only, no bundle paths or code. The registry has no MCP mutation tool: install/enable/disable/remove are operator CLI/REST only |
| `get_extension_manifest` | Sends nothing | Reads one extension's full `extension-manifest@1` document: the declared tool allowlist, network class and budgets that bound `invoke_extension`, plus signature status and integrity hashes. Read-only |
| `invoke_extension` | Sends per the manifest's tool allowlist (read class = safe methods only), through the shared sender | Runs an enabled extension in the sandbox child (no db, no sockets of its own); every `bc.<tool>(args)` call must be in the manifest, budgets cut the run, scope/freeze/flow recording/audit apply unchanged, and output is redacted. Registry mutation is operator-only; `write`/`probe`-class extensions do not invoke yet (contract-gated chain step, planned) |
| `export_case` | Sends nothing | Returns redacted deterministic Markdown with verdict provenance (rule id/version or operator override), hashes and comparison metadata |

### Contract-bound chains (Stage 4)

An agent plans and runs bounded chains; the operator approves. Approval and
step resolution are operator-only (UI/CLI) — no MCP tool can approve, deny or
resolve. Every send goes through the write-ahead intent protocol (budget
charged + send-intent audited before any socket) and is re-checked against
the contract per hop.

| Tool | Network behavior | State behavior |
| --- | --- | --- |
| `plan_chain` | Sends nothing | Validates contract + typed plan, stores the run `pending-approval` bound to both canonical hashes |
| `run_chain` | Sends per plan steps, gated | Executes the approved run: write-ahead intent per send, contract/lab gates refuse pre-socket, crash → `needs-resolution` (never auto-retried) |
| `get_chain` | Sends nothing | Reads run status, contract, every step's state, flow links and errors |
| `cancel_chain` | Sends nothing | Requests cancellation; the runner stops between steps; audited |
| `verify_chain` | Sends nothing | Recomputes hashes; every send step must carry its write-ahead intent audit |

### Advanced discovery and authorization

These tools require an explicit target and bounded budgets. Browser-backed SPA
discovery loads same-origin documents only and never clicks or submits forms.
Authorization replay uses the shared sender.

| Tool | Network behavior | State behavior |
| --- | --- | --- |
| `discover_spa` | Loads bounded same-origin pages through dedicated Chromium/CDP; blocks out-of-scope requests | Records discovered proxy flows and can attach them to a case as proof |
| `run_authz_matrix` | Replays one captured request as anonymous plus the named roles | Compares status/length/body and can attach divergent flows as case proof |
| `list_role_profiles` | Sends nothing | Lists operator-configured roles by name, header count and non-reversible fingerprint — never the values |

**Role profiles (Stage 1.7).** `run_authz_matrix` references roles by NAME:
the engine resolves a configured profile's credential headers at send time
(the sender is their sole consumer), so values never travel in the call, the
result, the evidence or the audit. Configure roles out-of-band with
`bc roles set <name>` (CLI/UI — values are stored encrypted under a local
key and are write-only). Inline `headers` in a role entry still work for one
transition: they are accepted with a deprecation warning because inline
values transit the MCP input and the client's transcript. Unknown roles are
refused (`unknown-role`) before anything is sent; snapshot imports carry
names only, with values reset (`role-not-configured` until re-configured).

### Inspect traffic or write findings

| Tool | Network behavior | State behavior |
| --- | --- | --- |
| `run_passive_scan` | Sends nothing | Stores passive findings for selected or recent flows |
| `crawl_target` | Sends same-origin GET requests only | Records discovered requests as flows |
| `mutate_flow` | Sends nothing | Builds the exact bytes of a mutated copy of a recorded flow |
| `send_request` | Sends the supplied raw HTTP request | Records the flow and writes an `mcp-send` audit entry |
| `save_poc_to_repeater` | Sends nothing | Parks the request for the operator's Repeater (`mcp-save-poc` audit entry) |

`crawl_target` accepts `target_url`, `max_depth` (1-5), and `max_pages`
(1-100). It discovers links and form actions in HTML and never leaves the
starting origin. `max_pages` bounds successful and failed attempts. Requests
outside configured scope are not sent.

### Code mode

Two tools turn the tool set into a programmable facade — the design and its
threat model live in [docs/code-mode.md](./code-mode.md).

| Tool | Purpose |
| --- | --- |
| `run_code` | Run a short JavaScript program that calls the tools through the `bc` facade — loops, filters and aggregates in one call |
| `get_code_api` | Return the generated facade documentation: every `bc.<tool>(args)` call with its arguments |

Each `bc.<tool>(args)` call maps 1:1 to the MCP tool of the same name and is
answered by the real tool handlers — scope enforcement, flow recording and
the audit trail apply unchanged. The call returns
`{ ok, data?, error? }` and never throws on tool-level failure; the script's
top-level `return` value (plus `console` output and run statistics) is the
`run_code` result.

The script runs in a throwaway sandbox child process with no filesystem
access and no engine state. Budgets are arithmetic,
enforced in the parent: a wall clock (default 30 s, max 120 s), an
actual-network-request budget (default 20, `0` disables direct sends and crawl),
a tool-call budget (500), and output/log caps. Redirect hops count individually.
A budget cut returns the partial result with `stats.cut` and the reason. Every
run writes an `mcp-run-code` audit entry with the script's sha256; each send
keeps its own `mcp-send` entry, and every actual request also gets a uniform
`network-request` audit entry with its run ID.

**Security boundary:** code mode is deliberately treated as hostile code.
`node:vm` is not a security boundary, and Node's permission model does not
cover raw network access. The script is therefore visible to the operator
before approval, the child receives no secrets or engine state, and the
parent enforces every budget and records the run. See
[ADR-26](./adr/adr-026-mcp-code-mode-sandbox.md) for the full threat model.

```json
{
  "code": "const scan = await bc.run_passive_scan({ ids: [12, 13] });\nreturn scan.data.results.filter(r => r.findings.length > 0);",
  "timeout_ms": 30000,
  "max_sends": 20
}
```

The sandbox budgets can be tightened per server with
`bc mcp --code-timeout-ms --code-max-sends --code-max-tool-calls
--code-max-output-bytes --code-max-log-bytes`.

## Verify the tools

Three suites cover the tool set, and they are complementary:

- `tests/mcp-all-tools.test.js` drives the server in-process over an
  in-memory transport against a local origin. It calls every tool and
  asserts on the answer. Two guards keep the set honest: a new tool that is
  not in the expected list fails the suite, and a tool that is not mentioned
  in this document fails it too.
- `tests/mcp-modes.test.js` proves the launch-mode parity (Stage 0.6): the
  engine-hosted HTTP endpoint, the stdio bridge, and standalone serve the
  same list; standalone refuses the engine tools with typed
  `capability-unavailable` errors and sends nothing; elicitation is relayed
  through the bridge; engine discovery rules (multiple-engines, stale
  records, project mismatch, credential rotation) hold.
- `docs/demos/mcp-tools-verify.mjs` runs the same sweep over the **real
  stdio transport** — a separate `bc mcp` process, a temporary database and
  a throw-away local origin, with an engine hosted in the script so the run
  exercises the bridge → engine topology end to end. Run it from the
  repository root:

  ```bash
  node docs/demos/mcp-tools-verify.mjs
  ```

  It prints a PASS/FAIL table and exits non-zero if a tool fails. Use it
  after changing anything in `engine/api/mcp_tools_*.js` or the stdio
  transport: the in-process tests cannot see a transport-level defect.

## Recommended workflow

1. Confirm the target is in scope with `check_scope`.
2. Use `list_flows`, `search_flows`, or `crawl_target` to find relevant flows.
3. Call `get_endpoint_context` before changing a request. The summary reports
   insertion-point names and locations, but deliberately does not return the
   original values.
4. Build the probe with `mutate_flow` — the engine encodes the value, re-frames
   `Content-Length` and returns the exact bytes. Send it with `send_request`,
   or park it with `save_poc_to_repeater` for the operator.
5. Capture a baseline with `get_flow` or `get_flow_body`.
6. Compare the baseline and probe with `compare` or `get_flow_body`.
7. Run `run_passive_scan` and inspect `list_passive_findings` when needed.
8. Export the stored request with `export_request` for reproducibility.

## Sending a raw request

`send_request` takes the complete request wire bytes as standard Base64. The
bytes include the request head and body exactly as they should be sent.

For an ASCII HTTP request, a client can prepare the value with Node.js:

```js
const raw =
  "GET /example HTTP/1.1\r\n" +
  "Host: example.test\r\n" +
  "Connection: close\r\n\r\n";

const request_b64 = Buffer.from(raw, "latin1").toString("base64");
```

The tool arguments are:

```json
{
  "request_b64": "<standard Base64 bytes>",
  "scheme": "https",
  "port": 443,
  "timeout_ms": 10000
}
```

On success, the tool returns a JSON payload containing the recorded `flow_id`
and HTTP `status`. Use that flow ID with `get_flow`, `get_flow_body`, and
`compare`.

`get_flow` returns raw heads as `req_head_b64` and `res_head_b64`; it does not
return them as plaintext header strings. Use `get_flow_body` for bodies.

## Materializing a mutation

`mutate_flow` builds the exact request bytes of a mutated copy of a recorded
flow — and **sends nothing**. It exists because hand-encoding a probe is
error-prone: models copy the wrong method, invent parameter names, and emit
malformed base64. The engine does the encoding instead.

Call `get_endpoint_context` first: it reports the insertion-point ids and the
forms (method, action, field names) without the captured values.

Two mutations are supported:

- `set_point` — replace one value in the recorded request.

  ```json
  {
    "flow_id": 412,
    "mutation": { "op": "set_point", "point_id": "query.q", "value": "1' OR 1=1--" }
  }
  ```

  The point ids look like `query.<name>`, `body.<name>`, `json.<name>` and
  `header.referer`. The engine encodes the value for its context (URL-encoding
  for query and body values, JSON escaping for JSON strings), refuses a value
  with CR/LF in a header, and re-syncs `Content-Length`.

- `set_form` — rebuild a form submission from the captured page.

  ```json
  {
    "flow_id": 412,
    "mutation": {
      "op": "set_form",
      "action": "/doLogin",
      "values": { "uid": "admin", "passw": "' OR 1=1#" }
    }
  }
  ```

  The engine reads the form out of the recorded response and uses its real
  method, action and field names; only the named fields are overridden. A
  field that does not exist in the form is refused (`unknown-form-field`)
  rather than silently added to the wire body. A cross-origin form action
  never inherits the baseline's `Cookie`/`Authorization` headers.

The answer carries `request_b64`, the resolved method/target/scheme/port, the
scope verdict of the **result** (`in_scope`), a preview of the request line
and host, and `"sent": false`.

Hand the bytes to `send_request` to fire them, or to `save_poc_to_repeater` to
park them for the operator. Both paths enforce the scope rules again in the
engine.

## Parking a POC in the Repeater

`save_poc_to_repeater` hands a prepared request to the operator instead of
sending it. It is the tool to use when a probe has been found but should be
reviewed (or fired) by a human first.

Give it exactly one source:

- `flow_id` — the stored request bytes of a recorded flow are reused.
- `request_b64` — the exact request bytes (head + body), base64-encoded.

```json
{
  "name": "SQLi ?id=1'",
  "request_b64": "<standard Base64 bytes>",
  "notes": "boolean probe on the id parameter"
}
```

The engine parks the request in the project database (`repeater_poc`) and
the web UI opens it as a new Repeater tab. Nothing is sent: the operator
presses **Send**. Because the MCP server runs in its own process, the
database is the hand-off — a POC parked while the UI was closed is still
there when the Repeater is opened.

Two rules are enforced in the engine, not in the model:

- The request must be routable (a complete head and a `Host` header).
- The target must be in scope. An out-of-scope POC is refused with
  `out-of-scope`, exactly like `send_request`.

The tool answers with the parked POC's id, name, host and target, plus
`"sent": false`.

## Tool errors

MCP distinguishes protocol failures from tool failures:

- A JSON-RPC error rejects the client call.
- A tool-level failure returns a normal result with `isError: true` and a
  message in `content[0].text`.

Clients should check `isError` before parsing tool text as JSON. For example,
an out-of-scope `send_request` returns plain text beginning with
`out-of-scope`, not a JSON object.

Missing capabilities answer with a **typed error object** as the tool text —
never an empty or silent success, and the tool never disappears from the
list:

```json
{
  "code": "capability-unavailable",
  "prerequisite": "run bc serve",
  "message": "send_request needs the running engine …"
}
```

`capability-unavailable` means the tool exists but this launch mode cannot
run it (standalone `bc mcp`: start the engine). `engine-unavailable` means
the bridge lost the engine (it restarts it, or pass `--port`). The same
vocabulary is used by the REST discovery route, so a client sees one schema.

## Safety and audit guarantees

MCP is a thin wrapper around the existing engine logic (ADR-14), not a second
request path:

- The shared sender performs the scope check before opening a connection.
- Raw request bytes are parsed leniently for routing and then sent through the
  common HTTP path.
- `send_request` records the exchange with source `agent`.
- Successful `send_request` calls create an `mcp-send` audit entry; a blocked
  out-of-scope send is also audited.
- `crawl_target` uses the same scope-enforced sender and records its flows;
  every attempt consumes the run's network budget and produces a
  `network-request` audit entry.
- **Secret boundary (Stage 1.2):** MCP output is redacted evidence — credential
  values, tokens, password-like fields, PANs and provider keys are masked
  before anything leaves the engine. The full tool×field inventory, the
  redaction policy and the residual risks live in
  [docs/egress.md](./egress.md); `tests/secret-boundary.test.js` proves zero
  hits across every surface, and `pnpm scan:secrets` scans the shareable docs.

These guarantees do not replace engagement authorization. Scope defines the
technical boundary; the operator must still ensure that testing the selected
target is authorized.

## Troubleshooting

### The client cannot start the server

- Use absolute paths for `engine/bin/bc.js` and the database.
- Verify that `node --version` works in the environment used by the client.
- Run `pnpm install` in the repository if dependencies are missing.
- Do not wrap the command in a shell script that prints to stdout; stdout is
  the MCP transport.

### `send_request` is rejected as out of scope

List the rules and check both include and exclude entries. The target host and
path must match an enabled include rule and no enabled exclude rule. A rule
can be added from the UI or with `POST /v1/scope`.

### `crawl_target` returns no pages

Check scope, DNS/connectivity, and whether the starting page contains links
or form actions. The crawler stays on the starting hostname and port and
records successful requests as flows.

### A stored response body appears empty

Use `get_flow_body` with the correct flow ID and side (`req` or `res`). The
raw head returned by `get_flow` does not contain the body.

### A raw request is rejected

Include a complete request head, a `Host` header matching the intended
target, and a byte-correct `Content-Length`. Base64-encode the full head and
body together.

## Implementation references

- `engine/bin/commands/mcp.js` — `bc mcp` command: discovery → bridge or standalone
- `engine/api/mcp_server.js` — MCP server and stdio transport
- `engine/api/mcp_bridge.js` — the stdio↔HTTP bridge (relay, reconnect, elicitation)
- `engine/api/mcp_http.js` — the engine-hosted Streamable HTTP endpoint (`/v1/mcp`)
- `engine/api/mcp_discovery.js` — runtime-record engine discovery (`bc mcp`)
- `engine/api/capability.js` — typed capability errors and the engine-tool gate
- `engine/api/runtime.js` — the per-run runtime record (PID, URL, credential, db path)
- `engine/api/code_mode/` — the run_code sandbox, mirror server and facade doc
- `engine/api/mcp_tools_read.js` — read-only tools
- `engine/api/mcp_tool_ws.js` — the WebSocket evidence read tool (`get_ws_messages`)
- `engine/api/mcp_tools_active.js` — crawl, passive scan, and raw send tools
- `engine/api/mcp_tools_poc.js` — the Repeater POC hand-off
- `engine/api/mcp_tools_mutate.js` — structured mutations (`mutate_flow`)
- `engine/api/mcp_tools_discovery.js` — scope, audit, OAST, browser and job views
- `engine/tools/probe/` — insertion points, form parsing, byte materialization
- `engine/tools/repeater.js` — parking a POC (shared by MCP and REST)
- `engine/pipeline/sender.js` — shared scope-enforced sender
- `tests/mcp-all-tools.test.js` — every tool, called end to end
- `tests/mcp-modes.test.js` — launch-mode parity: HTTP, bridge, standalone, discovery
- `tests/mcp-expected-tools.js` — the expected tool list (shared guard fixture)
- `tests/code-mode.test.js` — the run_code sandbox: budgets, isolation, scope, audit
- `tests/mcp-stdio.test.js` — the stdio server exits cleanly when the client hangs up
- `docs/demos/mcp-tools-verify.mjs` — the same sweep over the real stdio transport
- `docs/adr/adr-014-mcp-observe-only-hooks.md` — architecture decision
- `docs/adr/adr-024-mcp-repeater-poc-handoff.md` — POC hand-off decision
- `docs/adr/adr-025-mcp-materialize-and-discover.md` — mutate/discovery decision
- `docs/adr/adr-027-local-api-trust-boundary.md` — the auth the HTTP MCP endpoint sits behind
