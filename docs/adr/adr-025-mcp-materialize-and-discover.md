# ADR-25: MCP materializes mutations and reads state — it does not own writes

- Status: Accepted
- Date: 2026-11-29

## Context

The Chat write path was removed in the 2026-11-25 Chat/agent cleanup, but
the engine half of ADR-22's structured probing survived in
`engine/tools/probe/`: insertion-point
extraction, form parsing, baseline loading and byte materialization. Nothing
called it any more — the code was dead, and the only way for an MCP client to
build a probe was to hand-encode base64.

That is exactly the failure mode ADR-22 documented: models copy the wrong
method, invent parameter names, and emit malformed requests. The fix was
engine-side, and it outlived the feature that introduced it.

At the same time the MCP tool set could not answer basic engagement
questions: "is this host in scope?", "did the OAST token come back?", "what
did the last Intruder job match?", "what did we already send?". The data was
in the database; the tools were not.

## Decision

**Split the MCP surface in two: a materialize step that cannot send, and
read-only discovery tools over stored state.**

- `mutate_flow` names a recorded flow and ONE mutation (`set_point` or
  `set_form`) and returns the exact wire bytes. It opens no connection,
  records no flow and writes no audit entry — it is not a write tool.
- `send_request` and `save_poc_to_repeater` are the tools for caller-supplied
  request bytes: one sends them, and the other parks them in the operator's
  Repeater. Both enforce the ADR-9 scope block in the engine.
  `crawl_target` remains a separate bounded same-origin GET path.
- The discovery tools (`check_scope`, `list_audit_entries`,
  `list_oast_payloads`, `list_oast_interactions`, `list_dom_sinks`,
  `list_browser_events`, `list_macros`, `list_intruder_jobs`,
  `get_intruder_results`) read stored rows and change nothing.
- Credential values stay out of the listings: a macro's request bytes and
  extracted token values are names-only, an Intruder job's template is
  metadata-only. The model asks for bytes explicitly (`get_flow`) instead of
  having every listing leak a session cookie.
- `mutate_flow` reports the scope verdict of the **result**, not of the
  baseline it came from: a captured in-scope flow does not authorize the
  mutated request.

The Chat-era confirmation pipeline (mode switch, budget, approval card,
hash check) is gone with the Chat panel. The guardrail that remains is
engine-side scope enforcement at send time plus the operator in the loop
through the Repeater.

## Alternatives rejected

- **One `send_request` with a `mutation` argument.** It would fold the
  materialize step into the write step and re-introduce the ADR-22 failure
  mode (the model would have to describe the mutation before seeing the
  bytes it produces).
- **A `probe_flow` write tool.** ADR-22 already rejected a second write
  tool: it duplicates gates and weakens the "one write path" property.
- **Exposing raw database rows.** A listing that returns every column
  (macro request bytes, token maps, Intruder templates) hands the model
  credentials it did not ask for.
- **Keeping the discovery data out of MCP.** The alternative is a REST call
  from the model side — the same information with an extra moving part.

## Consequences

- The model builds probes by naming a point, not by writing HTTP. The engine
  keeps the encoding, the framing and the form semantics in one place.
- `mutate_flow` is safe to call: it cannot send. Every send still goes
  through the shared sender, so the scope block and the audit log apply
  exactly as they do for a raw request.
- The tool count grows (15 → 25), so the tool descriptions carry the
  workflow: `get_endpoint_context` → `mutate_flow` → `send_request` or
  `save_poc_to_repeater`.
- The dead `engine/tools/probe/` module became the public API of the
  mutate path instead of rotting; its barrel now exports only what callers
  outside the module use.

Verified by `tests/mcp-tools.test.js` (the mutate and discovery cases) and
`tests/mcp.test.js` (the shared tool set).
