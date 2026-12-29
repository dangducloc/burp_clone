# Secret boundary and egress inventory (Phase 3 Stage 1.2)

Where a byte may travel, and in which form. The data model has three artifact
classes; every surface below is classified into exactly one.

## The three artifact classes

1. **Raw local** — original wire bytes, `repeater_poc`, raw project backup
   (`bc project save/restore`), and the UI/REST inspection path. **Trusted-local
   only**: never exported unredacted, never sent to an MCP client. Under a
   same-user shell posture (Posture B) this class is reachable by the agent —
   that is the documented procedural limit, not an oversight.
2. **Replay templates / opaque handles** — request templates with role
   placeholders and declared derived-value bindings, resolved inside the
   engine; opaque handles bound to project+flow+field. (The mutation handle
   lands with the Stage 4 materialiser; until then the egress shapes below are
   redacted and marked.)
3. **Redacted evidence** — the only form allowed in MCP output, audit entries,
   reports, logs and shared exports. Produced by `engine/tools/redact.js`.

## Egress inventory (tool × field)

| Surface | Field(s) | Class | Treatment |
| --- | --- | --- | --- |
| `get_flow` | `req_head_b64`, `res_head_b64` | redacted evidence | credential header values masked (`[redacted:<name>]`), `credential_headers_redacted: true` marker |
| `get_flow` | `target`, `notes` | redacted evidence | query-token/secret shapes masked |
| `get_flow_body` | `data` (text) | redacted evidence | secret shapes masked; `redacted: [...]` lists the kinds that fired |
| `get_flow_body` | `data` (base64, binary slice) | raw local fidelity view | binary passes byte-exact (its documented contract); binary content is NOT pattern-scannable — residual, stated |
| `get_flow_body` | `origin.target` | redacted evidence | query-token shapes masked |
| `list_flows`, `search_flows`, `get_sitemap` | `target` | redacted evidence | via the shared `flowSummary` projection |
| `get_ws_messages` | `text_preview` | redacted evidence | UTF-8-only, secret shapes masked, capped at 2048 chars; binary frames report `size` only - frame bytes never egress (Phase 5) |
| `export_request` | exported curl/Python text | redacted evidence | credential header values masked; the operator re-supplies secrets when reproducing (raw path: the UI/REST export) |
| `mutate_flow` | `request_b64` | redacted evidence + marker | credential headers masked, body secret shapes masked, Content-Length re-synced, note explains the Stage 4 handle path for full-fidelity authenticated mutations |
| `compare` | diff rows (`a`/`b`) | redacted evidence | line content masked |
| `run_code` | `result`, `error`, `logs` | redacted evidence | every string redacted; `redacted: [...]` reports the kinds |
| `record_retest` | `res_b64` | redacted evidence | lossless-text slices redacted; binary passes byte-exact (REST retest path stays raw: trusted-local) |
| `create_case`, `attach_evidence`, `get_case`, `export_case` | — | redacted evidence | metadata + hashes only; raw bodies/headers/cookies/DOM values never enter; dynamic strings (targets, paths, page URLs, operator notes) redacted then escaped |
| `list_macros`, `list_intruder_jobs`, `get_intruder_results`, `list_oast_*`, `list_dom_sinks`, `list_browser_events` | — | redacted evidence | names/metadata only (credential values, templates and tokens were never in these shapes) |
| `send_request`, `save_poc_to_repeater`, `crawl_target` | responses | — | flow_id/status/metadata only; the recorded flows and parked POC are **raw local** (trusted-local), never egress |
| `list_role_profiles` | — | redacted evidence | role names + non-reversible fingerprints only; values live in the encrypted store, consumed only by the sender |
| audit log | `params`, `result_summary` | redacted evidence | built from ids/hosts/statuses only — no raw secrets by construction (test-proven) |
| bus events / UI logs | — | redacted evidence | metadata only |
| `bc project save` (raw backup) | whole db | **raw local** | trusted-local; explicitly EXCLUDED from the egress checks below; sharing uses redacted exports (Stage 7 bundle) |
| UI / REST `/v1` | raw inspection | **raw local** | trusted-local (ADR-27 credential); reachable by Posture B — documented |

## Redaction policy

`engine/tools/redact.js` masks secret SHAPES, never whole documents:

- credential header values (`authorization`, `proxy-authorization`, `cookie`,
  `set-cookie`, `x-api-key`) — line form and quoted export form;
- `Bearer`/`Basic` token values anywhere in text;
- URL userinfo passwords (`//user:pass@host`) and query tokens
  (`?token=`, `&key=`, `&sig=`, `&password=`, `&api_key=`, …);
- password-like JSON fields and form fields (`password`, `secret`,
  `client_secret`, `api_key`, `access_token`, …);
- PAN-like digit runs — masked only on a real Luhn checksum match;
- known provider key prefixes (`sk-…`, `ghp_/gho_/ghu_/ghs_/ghr_/ghp_…`,
  `AKIA…`, `xox?…`);
- operator custom patterns: `BC_REDACT_EXTRA` = JSON array of
  `{name, pattern}` (invalid entries are skipped, never fatal).

Every mask leaves a visible marker (`[redacted:<kind>]`) so the evidence still
shows WHAT was there structurally. Redaction is a view transformation: stored
raw bytes are untouched (ADR-2).

**False-positive policy (stated):** patterns are deliberately narrow —
field-name based, Luhn-validated, or known-prefix based. Over-masking is
acceptable (evidence keeps hashes/lengths and the trusted-local raw view stays
available for review); unknown shapes are the custom-pattern hook's job and
the CI secret scan's. A standalone JWT is NOT masked on purpose: it is an
analysis target (the Decoder exists for it) and its secrets travel in the
Authorization header — which IS masked.

**Residual risks (honest list):** binary base64 slices are not pattern-scannable
(fidelity contract); a determined script can reconstruct a secret only if the
secret itself crossed some other boundary first; Posture B can read the raw
local class and the role key file (procedural limit — the key/anchor boundary
needs a separate principal, Stage 1.1/1.3 threat model).

## Verification

- `tests/secret-boundary.test.js` — every secret shape → zero hits across the
  MCP surfaces, audit and reports; custom patterns end-to-end; the raw backup
  is explicitly excluded (it legitimately contains raw bytes).
- `pnpm scan:secrets` (`scripts/secret-scan.mjs`) — CI scan over docs/README
  for high-signal secret shapes (fixtures/docs/reports surfaces).