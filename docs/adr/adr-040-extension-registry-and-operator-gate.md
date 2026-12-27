# ADR-40: Extension registry, manifest, and the operator-only mutation gate

- Status: Accepted
- Date: 2026-12-28
- Supersedes: nothing; closes the "extension manager" backlog item that
  PLAN.phase2.md deferred ("no extension manager before API authentication
  and capability boundaries are established") and PLAN.phase3.md carried
  forward with the capability manifest.

## Context

The last backlog item needed a plugin surface, but every earlier plan
refused to ship one before the trust model was real: per-run API auth
(ADR-27), a shared execution context (ADR-28), the contract gate (ADR-38),
code-mode budgets (ADR-26), the kill switch, and the hash-chained audit.
Those exist now. The remaining design question was who may install code:
an agent-readable but operator-gated registry, or an agent that finds and
executes extensions on its own.

The deciding scenario is prompt injection. The agent reads untrusted
target content all day; a page that can say "install this extension" is a
page that can run code on the tester's machine. That rules out any MCP
mutation path regardless of how convenient it would be.

## Decision

1. The registry is operator state: `bc extension install|enable|disable|remove`
   and the REST `/v1/extensions*` routes are the only mutation paths.
   There is no MCP tool for any of it, and the all-tools guard fails if
   one lands without a test.
2. Extensions install from a **local signed bundle** (Ed25519, the
   evidence-bundle envelope). Unsigned installs exist only behind an
   explicit dev flag, are stored flagged, and are audited. There is no
   downloader; the bundle path is a local directory.
3. The **manifest is the runtime authority**: a strict
   `extension-manifest@1` schema declares the tool allowlist, the network
   class, and the budgets. Manifest budgets can only lower parent caps.
4. `enable` re-verifies the managed bundle (hash + signature status), so
   what runs is byte-identical to what was verified at install time.
5. The registry is machine-local: it is absent from the snapshot table
   policy, so merges never import installed extensions. Run records — the
   redacted evidence — do travel (see ADR-41 for the runtime).

## Consequences

- Agents get a reviewable capability inventory (`list_extensions`,
  `get_extension_manifest`) and can plan around what exists — the same
  read-only pattern as `list_verdict_rules`.
- Install friction is deliberate: an operator reviews a bundle before it
  exists on the machine. No marketplace, no network install, no
  auto-update; those stay non-goals.
- Burp `.jar`/`.py` compatibility remains out of scope, unchanged from
  PLAN.md's original out-of-scope list.
- The evidence-bundle signing envelope is reused rather than duplicated
  (`publicKeyFingerprint` from `engine/report/bundle.js`), so one key
  posture covers both artifacts.
