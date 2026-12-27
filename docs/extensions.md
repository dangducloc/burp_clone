# Extensions (Phase 4.1)

An extension is a small operator-installed script that runs inside the
engine sandbox and drives the same guarded tools the agent uses. The
registry answers the last backlog item — the extension manager — in the
only shape this codebase allows: **the operator controls what is
installed; the agent can read it and run it; nothing can mutate the
registry through MCP** ([PLAN.phase4.md](../PLAN.phase4.md)).

## The surfaces

| Surface | Who | What |
| --- | --- | --- |
| `bc extension install/enable/disable/remove` | operator | lifecycle CLI, against the live engine |
| `POST/GET/DELETE /v1/extensions*` | operator | the same lifecycle over REST (per-run credential) |
| `list_extensions`, `get_extension_manifest` | agent | read-only MCP discovery |
| `invoke_extension` | agent | bounded execution in the sandbox |
| `attach_evidence` | agent | link a run record to a case (`extension_run` kind) |

There is deliberately **no MCP tool that installs, enables, disables, or
removes** — an agent that could install code has won, because page content
is untrusted and prompt injection must never reach "run arbitrary code on
the tester's machine". The all-tools guard fails if such a tool lands
without a test.

## Bundle format

```
bundle-dir/
  manifest.json     extension-manifest@1 (the schema lives in
                    engine/extension/manifest.js — strict, unknown fields
                    rejected)
  main.js           the entry file (a plain script, NOT an ESM module — it
                    runs wrapped in an async function, top-level `return`
                    allowed, startup arguments on the `bcArgs` global)
  signature.json    Ed25519 over the canonical manifest + per-file hashes
```

Pack with `writeExtensionBundle(dir, { manifest, files, signingKeyPem })`
(`engine/extension/index.js`). Install verifies the signature against the
key embedded in `signature.json`; trust that key only after comparing its
fingerprint out of band, exactly like report bundles. `bc extension
install --allow-unsigned` accepts an audited unsigned-dev install; the row
is stored flagged and the audit entry says so.

Manifest fields:

- `capabilities.tools` — the explicit allowlist the facade enforces; an
  empty list means compute-only.
- `capabilities.network_class` — `read` | `write` | `probe`. **Phase 4.1
  invokes read-class extensions only**; a write/probe manifest refuses
  invocation with a typed error naming the contract-gated chain step as
  the prerequisite (planned — see ADR-041).
- `budgets` — `wall_clock_ms` (≤ 120 000), `max_tool_calls`, `max_sends`,
  `max_output_bytes`. Per-call arguments can only lower them.

## Lifecycle

```bash
node engine/bin/bc.js extension install ./my-bundle --note "from review"
node engine/bin/bc.js extension enable my-ext
node engine/bin/bc.js extension list
node engine/bin/bc.js extension disable my-ext
node engine/bin/bc.js extension remove my-ext
```

`enable` re-verifies the managed bundle (hash + signature status): a
tampered or replaced bundle refuses to enable. Install copies the bundle
into the engine-managed directory (`--extensions-dir`, default
`data/extensions`), so the source location can change afterwards.

## Invocation model (`invoke_extension`)

- The entry runs in the **same sandbox child as `run_code`** — the pinned
  Node with the process permission model, no filesystem, no network of its
  own, code generation disabled. This is a **residual-risk containment,
  not an OS sandbox** ([ADR-26](./adr/adr-026-mcp-code-mode-sandbox.md)).
- Every `bc.<tool>(args)` call is answered by the real registered tools
  through the mirror: the shared sender, the scope block, the freeze,
  flow recording, and the audit trail apply unchanged.
- The facade is filtered by the manifest: an undeclared tool is refused
  before dispatch. Read-class extensions may only cause safe methods
  (GET/HEAD/OPTIONS) — a POST through `send_request` is inspected and
  refused pre-dispatch, no socket, no budget charge.
- Budgets cut the run: wall clock kills the child (terminal-state wait),
  tool-call/send/output caps refuse further work. A `network` or `global`
  freeze refuses the invocation itself.
- The result is redacted (Stage 1.2 egress pipeline) and stored as an
  `extension_run` record; with `case_id` the run attaches to the case as
  `proof` evidence. **Extensions never write verdicts** — conclusions come
  only from the engine's deterministic rules or an operator override.

## Snapshot behavior

The extension **registry is machine-local**: it is absent from the
snapshot table policy, so a merge never imports installed extensions.
The **run records travel** (`merge_new_ids`): redacted results remap to
new ids and case evidence links follow them. A case imported from another
machine keeps its extension-run evidence as the redacted summary it
already was.

## Honest limits

- The sandbox is not an OS boundary (ADR-26 posture); the parent controls
  budgets, the sender, and audit — not the child's every instruction.
- One extension child runs at a time per MCP server; `invoke_extension`
  is not on the mirror, so a child cannot spawn children.
- Write/probe-class extension invocation is planned, not shipped: it
  needs the contract gate, and Phase 4.1 refuses it rather than shipping
  an ungated send path ([ADR-041](./adr/adr-041-extension-runtime-containment.md)).
