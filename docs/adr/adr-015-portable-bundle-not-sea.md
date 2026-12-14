# ADR-15: Packaging is a portable bundle, not a single-binary SEA

- Status: Accepted
- Date: 2026-11-12 (post-MVP backlog)

> **Current-state note (2026-12-12):** the original bundle included the
> then-existing `engine/` and `agent/` workspaces. The Chat/agent workspace was
> later removed, so the packaging script now deploys and copies `engine/` only.
> The portable-bundle decision and native-addon constraints are unchanged.

## Context

PLAN §11 listed *single-binary packaging (Node SEA)*. Two properties of this
app decide whether that is reachable at all.

1. **Native addons.** `better-sqlite3` ships prebuilt binaries
   (`prebuilds/win32-x64.node`, …). `re2` ships none — it is compiled from
   source at install time (`node_modules/.pnpm/re2@*/node_modules/re2/build/Release/re2.node`).
2. **How SEA works.** `node --experimental-sea-config` embeds exactly *one*
   JS entry point; every other module has to be bundled by a bundler the repo
   does not depend on, and there is no module resolution from disk inside a
   SEA — `require("better-sqlite3")` would need the `.node` at an absolute
   path. Both native packages locate their binding relative to their own
   package directory (`__dirname`, `fs`, `node-gyp-build`), which does not
   exist in a bundle.

A SEA binary would therefore still need a sidecar directory holding the
`.node` files: it would not be a single file, and it would need a bundler
dependency plus per-native-module loading patches.

Options considered:

- **(a) SEA + sidecar native + esbuild.** New dependency, patches the load
  path of every native module, and the failure mode is nasty: JSON endpoints
  work, the first SQLite or RE2 call breaks.
- **(b) Portable bundle.** Own Node runtime + app sources (plain JS ESM —
  nothing to compile) + the production dependency closure with symlinks
  materialized + the built UI served by the engine; zipped. No new
  dependency, and verifiable by booting it.
- **(c) Defer packaging** and record the gap.

## Decision

**(b).** `scripts/package.mjs` (`pnpm package`) builds
`dist/burpclone-<version>-<platform>/` plus a zip:

- **One process.** The UI is built by Vite into `ui/dist` and served by the
  engine (`bc serve --ui-dir ui/dist`, `engine/api/static.js`), so the bundle
  runs proxy :8080 and API+UI :8081 together. Same origin means the UI needs
  no dev proxy.
- **Both closures.** `pnpm deploy --prod --legacy --ignore-scripts` runs for
  `engine` *and* `agent`, because engine code imports agent code by relative
  path (`../../agent/…`) while the AI SDK lives in agent's own dependencies.
- **`--ignore-scripts`, then patch.** No build toolchain is assumed. `re2`'s
  `build/` directory is copied from this machine's install — the same
  platform and the same Node ABI the bundle ships — and `better-sqlite3`
  needs nothing because it uses its prebuilds.
- **Symlinks materialized.** pnpm links packages inside the deploy directory;
  a zip cannot carry those links. Dereferencing at copy time keeps pnpm's
  exact resolution, so there is no re-flattening and therefore no version
  guessing on our side.
- **Verify by running it.** The script boots the bundle and checks the API,
  the UI shell (with its CSP), a scope rule (RE2 + SQLite in one request) and
  the sitemap; it fails loudly otherwise. The packaged UI was additionally
  loaded in the pinned Chromium: the app renders, no CSP violation is logged,
  and the events WebSocket connects (`tap live`) under the shell policy.

## Consequences

- The artifact is **platform-specific by construction** (Node binary + native
  addons): a Windows x64 bundle does not run on Linux. Building for another
  platform means running the script on that platform.
- Size is dominated by `node.exe` and the dependency closure — measured
  182.8 MB on disk and 65.2 MB zipped (win32-x64, 2026-11-12). Two earlier
  attempts are worth remembering: the *isolated* linker needed dereferencing
  for a zip and inflated the same tree to 494 MB, and `pnpm deploy --legacy`
  joins an absolute target path onto the package directory, so the staging
  directory has to be relative and on the same drive (`.tmp/package-staging`).
- `bc serve --ui-dir` is now a first-class mode; it is also useful on its own
  for anyone who wants the built UI without Vite.
- Chrome for Testing is not bundled: the launcher downloads the pinned build
  into `data/browsers` on first use (ADR-6, documented in the bundle's
  `BUNDLE.txt`).
- SEA stays on the backlog only as "SEA + sidecar, with a bundler" — the two
  blockers are written down here, so it is no longer a quick win.
