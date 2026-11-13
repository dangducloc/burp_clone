# ADR-20: Multi-step autonomous agent — read-only by construction, task as a first-class object

- Status: Accepted
- Date: 2026-11-13 (post-MVP backlog)

## Context

The backlog's last open item (PLAN §11 "Remaining") was "a multi-step
autonomous agent (beyond M11)". The pieces to reuse already existed: the M8
tool loop (`agent/loop.js::runAgent`) with its round cap and per-question
output budget, the four read-tool executors (`engine/chat/tools.js`), the
shared audit log, the WebSocket bus, and the M11 guardrail model (ADR-7).

Four things had to be decided before code:

1. **What is a task?** A mode of a chat session, or its own object?
2. **Read-only or write-capable?** M11 proved a tricked agent is still blocked
   by the engine — but every one of its write senders parks the turn on an
   in-memory confirmation card that a human clicks. An autonomous run has no
   human to click it.
3. **Where does progress live?** In process memory, or persisted?
4. **How does the loop terminate?** The M8 loop already forces a final answer
   at the round cap; does a task want the same, and what is "the answer"?

## Decision

**A task is its own first-class object, not a chat mode.** `agent_task`
(migration 016) stores the goal, a status lifecycle
(`pending → running → done | error | cancelled`), the step budget, the final
report and usage; `agent_step` is the journal (one row per tool call, its
result, and the report). A task is deliberately **not** linked to a chat
session: it is a goal the agent works on its own, with its own budget and audit
trail. The run streams on the `agent` bus event so the UI follows it live, and
the journal means a run can be reconstructed from the database alone.

**Tasks are read-only by construction.** The model is offered exactly
`READ_TOOLS` (`search_history`, `get_response`, `get_sitemap`,
`diff_responses`) and the executor map contains only those four. There is no
write tool to unlock, no session mode to check, and no confirmation card to
re-implement — a `send_request` attempt becomes the loop's own
`unknown tool: send_request` error, which is verified by test. ADR-7 carries
over unchanged: the safety is a property of what the engine hands the model,
not of the prompt. The task system prompt states the read-only contract so the
model reports "this needs an active probe" instead of failing silently.

**The run reuses `runAgent` verbatim.** Same round cap (the task's
`step_limit` is its `maxRounds`), same `<untrusted_http_data>` wrapping, same
byte-budget cut, same forced final answer at the cap — which is what becomes
the report. A second loop would have to re-earn the M8 eval's invariants.

**Lifecycle writes are guarded by the current status.** Only a `pending` row
transitions to `running` (`setAgentTaskStatus`), which is also the
crash-recovery boundary: a `running` row left behind by a dead process never
resumes on its own — it stays until the user cancels or deletes it. The run
loop and the cancel path cannot race past each other because both go through
the same guarded `UPDATE … WHERE status IN ('pending','running')`.

**A step whose task was deleted mid-run is dropped, not fatal.** `addAgentStep`
catches the `SQLITE_CONSTRAINT_FOREIGNKEY` and returns 0 (the `addWsMessage`
pattern); the run stops journaling but does not crash — the same lesson the
WebSocket recorder and the flow batch writer already paid for.

**The task shares the chatbot's provider.** `createApiApp` builds the
`AgentTaskManager` with `getProvider: () => chat.getProvider()`, so provider
hot-swap and the per-kind model selection apply to tasks too. A missing
provider answers `503 llm-not-configured` at creation instead of failing the
task a moment later.

**Rejected alternatives:**

- **A chat "autopilot" mode.** Reusing `chat_session` would have forced the
  task's budget and audit trail to share a thread's, and a task is not a
  conversation — the journal is its own shape.
- **Letting tasks call write tools.** That would mean either an unattended
  write (breaks ADR-7/Gate C) or a confirmation card no one is watching.
  Read-only is the honest boundary; write work stays in Chat, behind the card.
- **In-memory-only task state.** A restart would lose every run and the UI
  could not replay one. The journal is cheap (SQLite) and is the evidence.
- **A durable scheduler/queue.** Tasks are few and short-lived; a
  fire-and-forget promise plus a persisted status is enough, and the idempotent
  `runTask` (a second call joins the in-flight run) closes the double-start
  hole.

## Consequences

- The M11 guardrail model is extended without touching it: tasks add a second
  surface over the same read tools and the same audit log, and they never
  reach the write gate.
- A run is reproducible from the database: `agent_step` plus the audit rows
  (`agent-task-created/started/tool/finished/cancelled/failed/deleted`).
- What is accepted as a trade-off: an interrupted run is not resumed (a
  deliberate non-goal — resuming a half-planned LLM loop is a different
  feature), and a task cannot ask a clarifying question mid-run (the goal has
  to be self-contained).
- Verification: `tests/agent-task.test.js` (lifecycle, journal order, budget
  cap, cancel, the read-only boundary, the REST surface, the bus stream) and
  `docs/demos/agent-task-verify.mjs` (a scripted, LLM-free run through the real
  manager, repository, migration and REST app).
