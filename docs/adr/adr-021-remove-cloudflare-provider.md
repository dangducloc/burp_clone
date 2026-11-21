# ADR-21: Remove the Cloudflare provider from the chat architecture

- Status: Accepted
- Date: 2026-11-21

## Context

The Cloudflare Workers AI provider (`@cf/openai/gpt-oss-120b`) shipped with
M8's provider+model selection (2026-11-11) and carried three endpoint
specifics the OpenAI-compatible surface did not cover: it rejects the AI
SDK's array-part message contents, it fails to parse the gpt-oss "harmony"
channel output (salvaged by `salvageHarmony`), and it sometimes answers 200
with an EMPTY final channel or a bare leaked `to=functions NAME` line
(2026-11-21 retest — both patched that day).

On the free tier the provider is quota-bound (the 2026-11-11 full-set re-score
was left pending a daily quota reset) and the account only reaches one model.
The retest showed a healthy 14/15 (93%) on the original 15 once patched — the
quality is not the problem; the maintenance and quota are. Every reliability
fix was endpoint-specific code that only cloudflare needs, and the eval's
provider-error plumbing grew a cloudflare-only branch with it.

Options considered: keep it patched (perpetual salvage maintenance for a
quota-limited single model), keep it unpatched as-is (silently wrong answers
when the endpoint leaks), or remove it.

## Decision

Remove the cloudflare provider from the architecture. The chat runs on two
kinds: `nim` (NVIDIA NIM, the gate model) and `local` (any OpenAI-compatible
server — Lemonade/Ollama/LM Studio). `enrichProviderError` moves into
`agent/providers/index.js` because the SDK providers' error path uses it;
`salvageHarmony` and the empty-final retry die with the module. The
`PUT /v1/chat/model` enum narrows to `nim | local`, and the eval runner's
provider-error regex drops the cloudflare-only "empty final answer" entry.

## Consequences

- The chat's runtime switcher, model catalogs and availability checks lose
  one branch each; `agent/providers/index.js` is back to two thin
  OpenAI-compatible clients with no endpoint-specific code.
- Cloudflare models are no longer selectable from the chat UI; sessions,
  history and audit are untouched (no schema column ever stored the kind).
- The provider's eval record stays in PLAN.md as history (34/50 pre-salvage
  on the full set, 14/15 post-fix on the original 15) and its results JSONs
  remain under `data/` (git-ignored).
- If Workers AI is ever needed again, the deleted `agent/providers/
  cloudflare.js` (with its three shape fixes, unit-tested) is one commit away
  in history — restored as-is or ported onto whatever the endpoint does by
  then.
- The stray `CLOUDFLARE_*` entries in the local `.env` are inert; harmless to
  leave or delete.
