# ADR-9: Two-tier scope — manual traffic forwarded, tool traffic hard-blocked

- Status: Accepted
- Date: 2026-10-24 (decided at plan v5; engine side shipped with M3–M5)

## Context

A pentest proxy sees two very different kinds of traffic. The analyst browses
manually with full knowledge and consent of what they click. Tools (Repeater,
Intruder, the future agent) fire requests programmatically, and an out-of-scope
request from a tool is indistinguishable from an attack on a system the
engagement never licensed. The engine must therefore not rely on the operator
(or, later, a prompt) to keep tools inside scope — safety lives in the engine,
not in prompts (ADR-7).

Options considered:

1. Block everything out of scope, including manual browsing. Rejected: the
   whole point of a proxy is to see the real browsing session, and analysts
   routinely visit hosts they are only reading about (a login portal, a CDN).
2. Trust the caller. Rejected: tools and the agent are exactly the components
   most likely to touch something unintended, and prompts can be injected by
   target data.
3. Two tiers: manual traffic is always forwarded and recorded, but flagged
   `in_scope` per rule; tool/agent-initiated traffic is hard-blocked in the
   sender when the target is out of scope. Chosen.

## Decision

Scope is a rule list (`scope_rule`: include/exclude host regex + optional path
regex, evaluated at capture time by `engine/pipeline/scope.js`). Tier 1: proxy
traffic (a human at a browser) is forwarded regardless of scope and flagged
`in_scope` on the flow — the UI shows an "out" badge and filters on it, and
"add host to scope" promotes a host from the flow view. Tier 2: the shared
sender used by Repeater/Intruder/agent tools (M6+) refuses to send anything
whose target does not evaluate in-scope, with no override at the tool layer.

Since M5, the same principle gates automatic rewriting: match & replace rules
are applied only to in-scope flows — rewriting an out-of-scope request would
be an unlicensed modification of a non-consenting system. Intercept holds are
explicit user actions on manually browsed traffic and remain available for any
host, but out-of-scope flows stay flagged.

## Consequences

- Manual browsing always works; scope affects only labels, filters, automatic
  rewrites, and (later) tool traffic.
- The sender-side hard block lands with M6's shared sender — until tools exist
  there is nothing to block; the capture-time flagging shipped in M4/M5 is the
  enforcement surface so far.
- All scope regex compiles on RE2 (ADR-11): a scope pattern cannot hang the
  engine even against adversarial hostnames.
- Excludes beat includes; disabled rules are skipped; invalid patterns are
  ignored defensively rather than breaking capture.
