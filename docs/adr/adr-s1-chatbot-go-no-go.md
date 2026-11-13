# ADR-S1: Chatbot go/no-go — the S1 spike says GO

## Status

Accepted (2026-11-09). Decision point recorded per the working conventions:
S1 ran after M10/M12 with the clone complete (Gate B PASS 2026-10-25).

## Context

PLAN v5 deferred the AI assistant to the very end and gave the project a
cheap exit ramp: the S1 spike (throwaway code in `spikes/s1_chatbot_har`)
answers "is a chatbot over the proxy history worth building at all?" —
measured, not vibes. Go threshold (proposed): roughly 70% correct answers
without dumping response bodies, and the result must be something we would
actually use.

## Setup

- Traffic: one scripted crawl of Juice Shop (localhost:3000) + DVWA
  (localhost:4280) through the engine proxy (`collect.mjs`) — 25 flows with
  real content: Juice Shop login (JWT, basket, wallet), DVWA login, SQLi
  `id=1'` returning a real MariaDB syntax error, reflected XSS, LFI.
- Tools (spike-local, in `spikes/s1_chatbot_har/tools.mjs`):
  - `search_history` — FTS5 over `flow_fts`, returns **summaries only** (id,
    ts, method, url, status, content types, body lengths, Set-Cookie count) —
    never bodies.
  - `get_response` — one flow's heads + response body truncated to
    `max_bytes` (default 4096, hard cap 16384). Credential header values are
    redacted; Set-Cookie keeps cookie **names** and redacts values.
- Agent loop (`agent.mjs`): OpenAI-compatible chat completions, round cap 12,
  every tool output wrapped in `<untrusted_http_data>`.
- Eval (`eval.mjs`): 22 questions (15 on the Juice Shop + DVWA crawl, 7 on a
  `demo.testfire.net` HTTPS crawl through the same proxy) with automated
  assertions (required tools, regex checks on the final answer, 16 KB
  per-question tool-output budget). Ground truth verified against the
  database before the first run.

## Deviation from the plan (deliberate)

The spike uses a hand-rolled zero-dependency fetch loop instead of the Vercel
AI SDK (which the plan names). Reason: the SDK was not approved for install
during the spike, and the measurement target — tool design, context budget,
answer quality per provider — does not depend on the harness. If the AI phase
proceeds (it does — see Decision), M8 installs the real SDK and the eval set
re-runs as its regression baseline.

## Results (2026-11-09)

### Original set — 15 questions (Juice Shop + DVWA only)

| Provider / model | Correct | Tokens/question | Tool calls/question | Max tool output |
|---|---|---|---|---|
| NIM `nvidia/nemotron-3.5-lightning-30b-a3b` | **14/15 (93%)** best run; 11–14 across runs | 6.6–11.7 K | 2.5–3.7 | ≤ 16.3 KB |
| NIM `z-ai/glm-5.3-flash` | **15/15 (100%)** | 4.5 K | 2.8 | 12.9 KB |
| Cloudflare `@cf/meta/llama-3.3-70b-instruct-fp8-fast` | **8/15 (53%)** | 3.6 K | 2.1 | 5.2 KB |

### Expanded set — 22 questions (adds 7 on `demo.testfire.net`, crawl same day)

| Provider / model | Correct | Tokens/question | Tool calls/question | Max tool output |
|---|---|---|---|---|
| NIM `z-ai/glm-5.3-flash` | **17/22 (77%)** | 6.1 K | 2.5 | 18.8 KB |
| Cloudflare `@cf/openai/gpt-oss-120b` | 14/22 (64%) | 9.5 K | 2.9 | 24.9 KB |
| NIM `nvidia/nemotron-3.5-lightning-30b-a3b` | 13/22 (59%) | 11.8 K | 3.0 | 23.1 KB |
| Cloudflare `@cf/openai/gpt-oss-20b` | 13/22 (59%) | 6.5 K | 2.8 | 15.1 KB |
| Cloudflare `@cf/meta/llama-3.3-70b-instruct-fp8-fast` | 7/22 (32%) | 3.6 K | 1.9 | 11.1 KB |

Raw runs: `data/eval-results-<provider>-<model>.json` (git-ignored; the
tables above are the record).

Notable:
- NIM's `meta/llama-3.3-70b-instruct` is retired (410) and several catalog
  entries 404 per account — model availability on NIM is account-specific;
  pick from the live `/v1/models` list, expect churn.
- `openai/gpt-oss-20b` and `minimaxai/minimax-m3.1-flash` hung past a 120 s
  timeout on NIM the day of the spike — every provider call now carries an
  `AbortSignal.timeout`. NIM `gpt-oss-120b` is retired (410); NIM `gpt-oss-20b`
  also hung on a bare "Say OK" prompt, so **gpt-oss is effectively
  Cloudflare-only for now** (both sizes work, 1–2 s first token).
- Cloudflare's llama-3.3 hit a hard platform limit mid-eval: the endpoint
  rejects multi-turn tool sessions ("This model only supports single-turn
  tool usage") after a first tool round on some requests.
- The Cloudflare models' failure mode is giving up: they answer from search
  summaries ("search results are empty") instead of following up with
  `get_response`. Tool-calling discipline, not knowledge, is the differentiator.

## What the eval caught (the real value)

Four iterations on the spike before the numbers above were trustworthy:

1. **Set-Cookie redaction removed the answer.** Redacting the whole header
   value erased cookie *names*, making "which cookies did DVWA set"
   unanswerable — the model burned its round cap searching for a name the
   tools could no longer produce. Fix: redact values, keep names. (M8's
   redaction layer must have a test for exactly this.)
2. **Search summaries need header presence.** `set_cookies` count on summary
   rows lets cookie questions resolve without pulling bodies.
3. **Models emit unicode lookalikes** (U+2011 non-breaking hyphen in
   `admin@juice-sh.op`, thin spaces in "Apple Juice"). Semantically correct
   answers failed naive regex assertions; the eval now folds NFKC + common
   punctuation before matching. Answer verification in M8 needs the same
   normalization.
4. **Tool-output budget is real**: one run blew the 16 KB budget chasing a
   1.2 MB `main.js` flow. `max_bytes` with a hard cap kept every other run
   inside budget (max observed 16.3 KB → 12.9 KB after the fixes).

## Decision

**GO.** Best results — 100% (15-question set) / 77% (22-question set) with
`z-ai/glm-5.3-flash` on NIM — sit at or above the ~70% threshold without
dumping bodies, and the result is genuinely useful (it answers real history
questions across three hosts with two small tools). Only `glm-5.3-flash`
clears the bar on the harder expanded set; the rest cluster at 32–64%. The
AI phase proceeds:

- M8 (read-only chatbot) installs the Vercel AI SDK, reuses the tool design
  from this spike (`search_history` summaries + `get_response` max_bytes),
  the `<untrusted_http_data>` wrapper, and value-keeping redaction, and
  adopts this eval set as its regression baseline (proposed M8 threshold: 90%
  on the same 15 questions).
- Provider guidance: NIM is usable but flaky (retired models, hangs, per-
  account 404s) — M8's two-provider requirement (one cloud + one
  OpenAI-compatible local) stands; `z-ai/glm-5.3-flash` on NIM is the current
  best cloud reference point.
- The spike stays in `spikes/s1_chatbot_har` (never imported by engine/ or
  agent/) and gets deleted once M8 supersedes it.

## Consequences

- ADR-7 (guardrails in the engine) becomes due at M11 as planned; nothing in
  the spike weakens the engine-side safety model — the spike is read-only.
- Eval variance is real (11/15 → 14/15 on the same model across runs): the
  M8 regression harness should run the set multiple times or report a range,
  not a single pass/fail.
- The eval set lives in `eval.mjs` as throwaway; M8 must port the questions
  and assertions into the repo's test layout when the SDK lands.

## Postscript (2026-11-12)

The spike was deleted as planned, once M8's eval superseded it. What it
produced lives on:

- the questions and assertions moved into `agent/evals/questions.js`, run
  through the real `ChatManager` by `docs/demos/m8-chat-eval.mjs` (M8's
  regression baseline);
- the crawl the ground truth was verified against moved from
  `spikes/s1_chatbot_har/data/` to `data/s1-crawl/` (git-ignored), rebuildable
  with `docs/demos/m8-eval-collect.mjs` + `m8-eval-collect-testfire.mjs`.
