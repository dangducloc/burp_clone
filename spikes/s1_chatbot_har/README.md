# S1: chatbot-on-HAR spike

Throwaway code (PLAN.md, change #11). Purpose: answer "is the chatbot worth building" at week ~7, before heavy investment.

- Location: `spikes/s1_chatbot_har/` — do not import from `engine/` or `agent/`; delete after the decision.
- Stack: Vercel AI SDK + `search_history` and `get_response` (with `max_bytes`) over the SQLite DB with an imported HAR (from M2b). No UI.
- Evaluation: 15 real questions about the traffic (endpoints with `id` parameters, explain a JWT, compare two responses); measure correct answers, tokens per question, tool calls.
- Go threshold (proposed): ~70% correct without dumping bodies, and you would actually use it. Record the outcome as ADR-S1.
- No-go or lukewarm: pivot (existing proxy as traffic source, keep only the chatbot) or accept the learning-first goal per ADR-12.
