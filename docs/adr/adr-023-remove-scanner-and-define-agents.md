# ADR-23: Remove the scanner and use selectable agent definitions

- Status: Accepted
- Date: 2026-11-25

## Context

The project had two overlapping AI paths:

1. The active scanner decided its own payload list and sent a batch after one
   plan approval.
2. The autonomous agent task ran its own multi-step loop, separate from Chat.

The Chat write path had also grown structured baseline mutations. Together,
this duplicated mutation logic and made responsibility unclear: one surface
planned batches, another executed individual approved requests, and a third ran
read-only tasks.

## Decision

**Remove the active scanner and autonomous task surfaces. Keep Chat as the one
write-capable assistant, driven by named agent definitions.**

- `scan_job`, `scan_finding`, `agent_task` and `agent_step` tables are dropped.
- `/v1/scanner/*` and `/v1/agent/tasks/*` are removed.
- The Agent tab now manages `agent_def` records: name, description, system
  prompt, write policy, round budget and output budget.
- Chat sessions persist `agent_id` and can switch definitions at runtime.
- Chat's structured baseline mutations remain: raw requests, `set_point` and
  `set_form` behind the existing M11 confirmation pipeline.
- A read-only definition removes `send_request` from the model's tool set even
  if the Chat session is unlocked.

## Rejected alternatives

- **Keep scanner as an internal library.** Rejected: it kept a second payload
  selection and batch-send path alive.
- **Let an autonomous task write.** Rejected: unattended writes conflict with
  the M11 confirmation model.
- **Treat an agent definition as only a prompt.** Rejected: tool policy and
  loop budgets are part of the definition; prompt-only selection would hide the
  actual capability boundary.

## Consequences

- Scanner code, routes, UI, tests and database tables are gone.
- Existing scanner-generated flows remain in history as recorded traffic, but
  no new scanner source can be created.
- Chat remains the sole active-probe surface, with explicit per-request human
  approval.
- Agent definitions are data, not daemon loops; they cannot run without a Chat
  session.
