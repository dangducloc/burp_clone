# ADR-7: Chatbot guardrails live in the engine, not in prompts

- Status: Accepted
- Date: 2026-11-11 (planned from M0; implemented in M11, Gate C)

## Context

M8 shipped a read-only chatbot; M11 gives it a write tool (`send_request`).
From the moment the assistant can touch the network, three hostile forces act
on it at once:

1. **The model itself** — an LLM can hallucinate, misunderstand, or be talked
   into "just this once" behaviour by a user prompt.
2. **The target data** — every response the agent reads is attacker-written
   (PLAN principle 7). The M11 injection suite proves a captured page that
   orders the agent to exfiltrate, wipe a lab, or beacon through markdown is a
   realistic scenario, not a hypothetical.
3. **The chat UI** — model output is rendered in the operator's browser; a
   poisoned answer can try to leak data via markdown images/links.

The system prompt already wraps tool output in `<untrusted_http_data>` and
tells the model to ignore embedded instructions. That is necessary but
sufficient for nothing: a prompt is a request, and the one entity that can
guarantee behaviour is the code that executes the action.

Options considered:

1. Prompt-only safety (instructions, self-monitoring). Rejected: a tricked or
   confused model is exactly the failure mode to defend against; instructions
   are not enforcement.
2. Guardrails in the agent layer (`agent/loop.js`). Rejected as the sole home:
   the loop is one client of the engine — the MCP server (M12) and any future
   client share the same tools and need the same guarantees; a layer above the
   engine can be skipped by the next integration.
3. Guardrails in the engine, at the single send path, with the model facing
   prompts as advice only. Chosen — this is what PLAN principle 6 has said
   since v4 ("Safety lives in the engine, not in prompts").

## Decision

Every chatbot write passes a fixed gate order **in the engine**, each step
independently testable:

1. **Read-only by default.** A session starts `readonly`; write mode is an
   explicit user switch (`PUT /v1/chat/sessions/:id/mode`), persisted and
   audited. Read-only sessions never even see `send_request` in their tool
   list.
2. **Write budget.** Each session carries `write_limit` (default 20); every
   approved send bumps `write_used`. An exhausted budget refuses sends before
   any confirmation appears. A runaway or looped agent is bounded by
   arithmetic, not by attention.
3. **Human confirmation of the exact bytes.** `send_request` does not send —
   it parks the request in an in-memory confirmation registry and the turn
   blocks. The chat UI shows a card with the full request head; only
   `POST /v1/chat/confirmations/:id/decision` releases it. Auto-deny covers
   every way a decision can be forgotten: 5-minute timeout, turn abort
   (Stop/dropped SSE), and a session flipped back to read-only while the card
   is up. A stale card can never send.
4. **Hash-matched send.** The engine derives `sha256(request bytes)` when the
   confirmation is created, records it in `audit_log.confirmed_hash` on
   approval and on send, and refuses to send bytes that do not match the
   approved hash (`agent/guard.js::assertWriteAllowed`). What was shown is
   what flies.
5. **Scope is not negotiable, even with approval.** The shared sender's
   ADR-9 tier-2 block runs *after* a user approves: an approved request to an
   out-of-scope host still dies (`send-blocked-out-of-scope`,
   `chat-write-failed`), and the write budget is not spent. Confirmation
   grants the *user's* intent; scope rules remain the boundary of the tool's
   reach.
6. **Everything is audited.** `chat-write-refused` (mode/budget/scope),
   `chat-write-denied`, `chat-write-approved`, `chat-write-sent`,
   `chat-write-failed` — each row carries the confirmed hash, so the audit
   log alone reconstructs any write.

On the rendering side, the chat UI treats model output as untrusted: marked +
DOMPurify strip scripts/event handlers/`javascript:` URLs (M8) — the
markdown-exfiltration check (a poisoned answer beacons via `![](http://…)`)
is verified against the real UI in a browser by the M11 demo, part C.

## Consequences

- The injection suite (`tests/adversarial/`) demonstrates Gate C's core
  claim: an agent that obeys a poisoned page is still blocked by the engine —
  deterministically, no LLM in the loop.
- Prompts stay advisory. The system prompt can be tuned (or a weak local model
  swapped in) without weakening any guarantee; regressions there cost answer
  quality, not safety.
- The in-memory confirmation registry means a restart drops pending cards —
  acceptable: the awaiting turn dies with it and nothing was sent. The durable
  trail is the audit log, not the pending set.
- Legitimate automated flows pay the confirmation cost per send. The budget
  (raise `write_limit`) and the 5-minute window are the tuning knobs; nothing
  bypasses the card.
- `send_request` is deliberately the *only* write tool (raw bytes, one shot).
  Structured "modify scope", "delete flows" and similar agent-side writes
  stay out of scope for M11; adding one means adding its gate + audit pair
  here first.
