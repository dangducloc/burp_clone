# S1: chatbot-on-HAR spike

Throwaway code (PLAN.md, change #11). Purpose: answer "is the chatbot worth building" — **after the clone is complete**, not before.

With the v5 reorder the AI phase moved to the very end: the clone ships and polishes first, and this spike runs immediately before the chatbot is built (i.e. after M9/M10/M12). Its only job is to give the project a cheap, honest exit ramp — a no-go costs almost nothing because the clone is already useful on its own (ADR-12).

- Location: `spikes/s1_chatbot_har/` — do not import from `engine/` or `agent/`; delete after the decision.
- Stack: Vercel AI SDK + `search_history` and `get_response` (with `max_bytes`) over the SQLite DB with an imported HAR (from M2b). No UI.
- Evaluation: 15 real questions about the traffic (endpoints with `id` parameters, explain a JWT, compare two responses); measure correct answers, tokens per question, tool calls.
- Go threshold (proposed): ~70% correct without dumping bodies, and you would actually use it. Record the outcome as ADR-S1.
- No-go or lukewarm: accept the learning-first goal per ADR-12 — the clone is already complete and useful by this point, so the no-go cost is tiny.

**Status (2026-10-28): not started.** The AI phase has not begun; the S1 spike waits on M9/M10/M12.
