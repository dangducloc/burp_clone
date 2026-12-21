# The report and evidence bundle

Stage 7's deliverable is an offline review package a client can open with a
browser and verify with `bc bundle verify` — no engine, no network, no
script execution.

## What is in a bundle

`bc bundle export -o <dir> [--db path] [--cases 1,2] [--key signing.pem]`
writes:

| File | Contents |
| --- | --- |
| `report.html` | the self-contained findings report: cover, executive summary, findings, verdict provenance, evidence timeline, retests, appendix |
| `cases/case-N.md` | per-case redacted Markdown (the Stage 2 case export) |
| `pocs/poc-N.json` | POC v1 replay templates — placeholders only, never credentials |
| `manifest.json` | every file's SHA-256, the case/poc index, and either an Ed25519 signature or an explicit `integrity_only` label |
| `VERIFICATION.txt` | the offline verification instructions |

## Guarantees

- **No scripts, strict CSP.** `report.html` carries
  `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">`
  and contains no `<script>`, no event handlers, no remote references.
- **Redacted evidence only.** Every dynamic string goes through the shared
  redaction pipeline (`engine/tools/redact.js`) and HTML escaping: credential
  headers, bearer tokens, query tokens, password-like fields, Luhn-valid PANs
  and provider key prefixes are masked before they are escaped. Raw bodies,
  cookies and DOM values are excluded by construction; each flow entry carries
  the SHA-256 of the stored request/response bytes instead.
- **Deterministic bytes.** Identical database state produces identical
  `report.html` and case/poc files. The only wall-clock value is the
  manifest's `generated_at`, documented as the single exception.
- **Leak check.** Before anything is written, the final bytes of every file
  are scanned (`detectSecrets` — marker-aware, so redaction markers do not
  false-positive). Any known secret shape refuses the whole export: no
  partial bundle is left behind.
- **Signature or honest label.** With `--key <pem>` (Ed25519, generated e.g.
  with `openssl genpkey -algorithm ed25519`) the manifest is signed; the
  signing key stays on the operator's disk, the public key + its fingerprint
  travel in the manifest for offline verification. Trust the embedded key
  only after comparing the fingerprint out of band. Without a key the
  manifest says `integrity_only` — hashes prove byte identity, not
  authorship.

## Verifying offline

```
node engine/bin/bc.js bundle verify <bundle-directory>
```

recomputes every file hash and checks the Ed25519 signature (or reports the
integrity-only label), printing `PASS`/`FAIL` with the first problem. The
same math works by hand: `sha256sum <file>` against `manifest.json → files`.

## Reproduction

The bundle deliberately does NOT carry raw request bytes, role profiles or
credentials. Live replay needs the burpclone engine, the operator's role
profiles, and an approved retest contract (Stage 6) — the POC templates show
exactly what would be replayed, as placeholders.
