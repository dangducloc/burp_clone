# S1: chatbot-on-HAR spike

Throwaway code (PLAN.md, change #11). Purpose: answer "is the chatbot worth building" — **after the clone is complete**, not before.

With the v5 reorder the AI phase moved to the very end: the clone ships and polishes first, and this spike runs immediately before the chatbot is built (i.e. after M10/M12). Its only job is to give the project a cheap, honest exit ramp — a no-go costs almost nothing because the clone is already useful on its own (ADR-12).

- Location: `spikes/s1_chatbot_har/` — do not import from `engine/` or `agent/`; delete after the decision.
- Stack: Vercel AI SDK + `search_history` and `get_response` (with `max_bytes`) over the SQLite DB with an imported HAR (from M2b). No UI.
- Evaluation: 15 real questions about the traffic (endpoints with `id` parameters, explain a JWT, compare two responses); measure correct answers, tokens per question, tool calls.
- Go threshold (proposed): ~70% correct without dumping bodies, and you would actually use it. Record the outcome as ADR-S1.
- No-go or lukewarm: accept the learning-first goal per ADR-12 — the clone is already complete and useful by this point, so the no-go cost is tiny.

**Status (2026-11-09): DONE — GO.** See [ADR-S1](../../docs/adr/adr-s1-chatbot-go-no-go.md). Eval set: 22 questions (Juice Shop + DVWA + demo.testfire.net). Best: `z-ai/glm-5.3-flash` on NIM — 15/15 on the original 15-question set, 17/22 on the expanded set. Cloudflare gpt-oss-120b/20b: 64%/59%; Cloudflare llama-3.3: 32% (and the endpoint rejects multi-turn tool sessions). The spike keeps running as the M8 baseline until the real SDK supersedes it.

Deviation from the plan: zero-dependency `fetch` agent loop instead of the Vercel AI SDK (no install was approved for the spike; the measurement does not depend on the harness). M8 installs the real SDK and re-runs this eval.

Run it:

```
node --env-file=../../.env collect.mjs          # engine on :8088, labs up
node --env-file=../../.env chat.mjs "question"  # interactive: node chat.mjs
node --env-file=../../.env eval.mjs nim         # or: eval.mjs cloudflare
```

Providers (set in `../../.env`): `NVIDIA_API_KEY`/`NVDIA_NIM_API_KEY`,
`CLOUDFLARE_ACCOUNT_ID` + `CLOUDFLARE_API_TOKEN`. Override the model with
`S1_MODEL`, the request timeout with `S1_TIMEOUT_MS` (default 120 s).
