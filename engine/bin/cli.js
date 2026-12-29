// Shared helpers for the `bc` command line (extracted from bc.js so the
// entry file stays under the 400-line rule). Pure argument/path helpers plus
// the usage text — no side effects on import.
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { readApiRuntimeState } from "../api/runtime.js";

/**
 * @param {string[]} argv
 * @param {string} name
 * @returns {string | undefined}
 */
export function flagValue(argv, name) {
	const index = argv.indexOf(name);
	return index === -1 ? undefined : argv[index + 1];
}

/**
 * The blob directory for a project DB lives next to it — so a DB at a custom
 * path (e.g. the eval fixture `data/s1-crawl/s1.sqlite`) keeps its oversized
 * bodies with it, and the MCP tools that derive the blob dir from the DB
 * path find them. The default `data/proxy.sqlite` still yields `data/blobs`.
 * @param {string} dbPath
 * @returns {string}
 */
export function blobDirFor(dbPath) {
	return join(dirname(dbPath), "blobs");
}

/**
 * The temporary directory for project exports and imports lives next to the
 * database but outside the blob directory: a half-written export (an
 * aborted download, a killed process) must never sit among the
 * content-addressed body files, where it looks like a body and survives
 * every blob cleanup.
 * @param {string} dbPath
 * @returns {string}
 */
export function tempDirFor(dbPath) {
	return join(dirname(dbPath), "tmp");
}

/**
 * The unpacked bridge extension, when it sits next to the code (both the repo
 * and the packaged bundle carry `browser-extension/`). Resolved from this
 * module, so it works from any working directory; absent means the browser
 * simply opens without it.
 * @returns {string | undefined}
 */
export function extensionDirFor() {
	const dir = resolve(import.meta.dirname, "..", "..", "browser-extension");
	return existsSync(join(dir, "manifest.json")) ? dir : undefined;
}

/**
 * The extension directory to actually load: a copy of the shipped extension
 * with `config.js` written for the engine this process serves, so the bridge
 * reports to the right API port without the user configuring anything (the
 * options page still overrides it). The copy lives in `data/extension`
 * (git-ignored scratch), never in the source tree.
 * @param {number} apiPort
 * @param {string} [credential] - current process credential; browser open reads
 *   the matching runtime file instead
 * @returns {string | undefined}
 */
export function prepareExtensionDir(apiPort, credential) {
	const source = extensionDirFor();
	if (source === undefined) return undefined;
	const runtime =
		credential === undefined ? readApiRuntimeState(apiPort) : null;
	const pairedCredential = credential ?? runtime?.credential;
	// one copy per API port: two bc processes (a serve and a browser open)
	// would otherwise overwrite each other's engine URL in the same file
	const target = resolve("data", `extension-${apiPort}`);
	mkdirSync(target, { recursive: true });
	cpSync(source, target, { recursive: true });
	// JSON, not a module: a service worker cannot `import()` (and `fetch` of an
	// extension-internal file is the supported way to read it)
	writeFileSync(
		join(target, "config.json"),
		`${JSON.stringify(
			{
				engineUrl: `http://127.0.0.1:${apiPort}`,
				...(pairedCredential === undefined
					? {}
					: { credential: pairedCredential }),
			},
			null,
			"\t",
		)}\n`,
		{ encoding: "utf8", mode: 0o600 },
	);
	return target;
}

/** Opens the UI bootstrap URL without logging its one-time fragment.
 * @param {string} url
 */
export function openUi(url) {
	const command =
		process.platform === "win32"
			? "cmd"
			: process.platform === "darwin"
				? "open"
				: "xdg-open";
	const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
	const child = spawn(command, args, { detached: true, stdio: "ignore" });
	child.unref();
}

/** @param {string[]} argv @returns {string | undefined} */
export function firstPositional(argv) {
	const rest = argv.filter(
		(a) =>
			!a.startsWith("-") &&
			a !== flagValue(argv, "-o") &&
			a !== flagValue(argv, "--db"),
	);
	return rest[0];
}

/** @param {string[]} argv @returns {string | undefined} */
export function firstPositionalAfterBrowser(argv) {
	const rest = argv.filter(
		(a) =>
			a !== "open" &&
			!a.startsWith("--proxy-port") &&
			!a.startsWith("--db") &&
			!a.startsWith("--cache-dir") &&
			a !== flagValue(argv, "--proxy-port") &&
			a !== flagValue(argv, "--db") &&
			a !== flagValue(argv, "--cache-dir"),
	);
	return rest[0];
}

export function usage() {
	console.log(`usage: bc <command>

commands:
  serve                     proxy + REST/WS API for the UI
      [--proxy-port 8080] [--api-port 8081] [--db data/proxy.sqlite]
      [--ui-dir ui/dist]    also serve a built UI from the API port
                            (the packaged bundle does this; dev uses Vite)
      [--open-ui]           open the packaged UI with its one-time bootstrap
      [--oast-port 8085] [--oast-host 127.0.0.1] [--oast-base-url URL]
                            out-of-band listener for OAST callbacks; the base
                            URL is what payloads carry (env BC_OAST_BASE_URL)
      [--ws-no-deflate]     strip Sec-WebSocket-Extensions from forwarded WS
                            upgrades so frames stay plain and mutable
  mcp                       MCP server (stdio) — bridges to a live engine for
      [--db data/proxy.sqlite]   this project db when one is running; otherwise
                            serves the same tool list standalone (engine tools
                            answer typed capability-unavailable errors)
      [--port N]            bridge to the engine on this API port instead of
                            discovering it (required when several run)
      [--code-timeout-ms 30000] [--code-max-sends 20]
      [--code-max-tool-calls 500] [--code-max-output-bytes 65536]
      [--code-max-log-bytes 16384]
                            run_code sandbox budget caps (docs/code-mode.md)
  browser open [url]        start the proxy + open an isolated Chrome for Testing
      [--proxy-port 8080]   proxy listen port (default 8080)
      [--db data/proxy.sqlite]  project database path
      [--cache-dir data/browsers]  Chrome for Testing cache
  ca export <file>          copy the public root CA cert to <file> for other
      [--ca-dir data/ca]    tools (docs/ca.md); the private key is never read
      [--force]             overwrite an existing <file>
  project save -o <file>    export the project to a snapshot file
      [--db data/proxy.sqlite]
  project restore <file>    restore a snapshot over the project database
      [--db data/proxy.sqlite]
  project compact           merge the search index, checkpoint the WAL and
      [--db data/proxy.sqlite]   rewrite the database without its free pages
  project gc                delete blob files no flow references any more
      [--db data/proxy.sqlite]   and stale export/import temp files
      [--dry-run]           report what would be deleted
  project prune             delete old event rows that lost their flow
      [--db data/proxy.sqlite]
      [--older-than 30]     days (default 30)
  control status            show the engine freeze state and in-flight work
  control freeze            engage the kill switch (operator only — no MCP
      --level network|global   tool can lift a freeze); network blocks agent
      [--port N]            /automation sends, global blocks every engine send
  control thaw              lift the freeze
      [--port N]            target a specific engine (default: the single
                            live one)
  extension list            operator extension registry (Phase 4.1 - no MCP
  extension install <dir>   tool can mutate it); install a signed bundle
      [--allow-unsigned]    directory, enable re-verifies the bundle hash,
      [--note text]         unsigned installs are audited as unsigned-dev
  extension enable|disable|remove <id>
      [--port N]            target a specific engine (default: the single
                            live one)
  chain pending             operator chain surface (Stage 5): the approval
  chain show <id>           queue, the one-screen contract display, approval
  chain approve <id>        with a typed plan-hash acknowledgement
       --reviewed <prefix>  (--allow-write/--allow-probe for nonzero budgets,
       [--allow-write]      channel=cli provenance), crash-step resolution,
       [--allow-probe]      run/resume, cancel and integrity verification —
  chain resolve <id> <step> all against the live engine, never through MCP
       <succeeded|failed|abort> --reason <text>
  chain run|cancel|verify <id>
      [--port N]            target a specific engine (default: the single
                            live one)
  bundle export -o <dir>   build the offline evidence bundle (Stage 7):
  bundle verify <dir>      report + redacted cases + POC templates + a
      [--db path]          hash-manifest signed with the operator's Ed25519
      [--cases 1,2]        key (integrity-only label without one); verify
      [--key key.pem]      recomputes hashes + signature offline. A detected
                           secret shape refuses the export.
  roles set <name>          configure a named role profile (credential
      [--db data/proxy.sqlite]   headers as a JSON object on stdin); values
                            are stored encrypted and never read back
  roles list                role names, header counts, fingerprints
  roles delete <name>       remove a role (runs referencing it fail
                            unknown-role until re-configured)`);
}
