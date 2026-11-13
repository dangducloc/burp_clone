#!/usr/bin/env node
import { cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { runMcpServer } from "../api/mcp_server.js";
import { createApiApp } from "../api/rest.js";
import {
	computeSpkiPin,
	ensureChromeExecutable,
	launchBrowser,
	pickFreePort,
} from "../browser/launcher.js";
import { createBrowserRecorder } from "../browser/recorder.js";
import { HookRegistry } from "../pipeline/hooks.js";
import { InterceptQueue } from "../pipeline/intercept.js";
import {
	exportProjectSnapshot,
	restoreProjectSnapshot,
	snapshotFilename,
} from "../project/snapshot.js";
import { startProxyListener } from "../proxy/listener.js";
import { loadOrCreateCa } from "../proxy/tls/ca.js";
import { BlobStore } from "../store/blobs.js";
import { openDb } from "../store/repo.js";
import { IntruderManager } from "../tools/intruder/manager.js";
import { OastManager } from "../tools/oast/manager.js";
import { startOastServer } from "../tools/oast/server.js";
import { ScannerManager } from "../tools/scanner/manager.js";

// bc — burpclone command line.
//
//   bc serve [--proxy-port 8080] [--api-port 8081] [--db path]
//       proxy + REST/WS API in one process (pair with the UI's Open Browser)
//   bc browser open [url] [--proxy-port N] [--db path]
//       proxy + isolated Chrome for Testing in one command
//   bc project save -o <file> [--db path]
//       write a self-contained project snapshot (run with the engine stopped)
//   bc project restore <file> [--db path]
//       install a snapshot as the project database (run with the engine stopped)
//
// When the browser closes in `bc browser open`, the profile is cleaned and
// the proxy stops.

const args = process.argv.slice(2);
const command = args[0];

// The chatbot provider (M8) is configured through .env — load it before any
// command dispatch so `bc serve` / `bc mcp` get the keys without --env-file
// flags. Imports above have no env reads at module top level, and the
// provider config is read lazily at request time, so this ordering holds.
// A missing .env is fine (loadEnvFile throws); real environment variables
// were already set and are not overridden.
try {
	process.loadEnvFile(".env");
} catch {
	// no .env file — everything stays defaultable
}

/** @param {string} name @returns {string | undefined} */
function flagValue(name) {
	const index = args.indexOf(name);
	return index === -1 ? undefined : args[index + 1];
}

/**
 * The blob directory for a project DB lives next to it — so a DB at a custom
 * path (e.g. the eval fixture `data/s1-crawl/s1.sqlite`) keeps its oversized
 * bodies with it, and the chatbot tools that derive the blob dir from the DB
 * path find them. The default `data/proxy.sqlite` still yields `data/blobs`.
 * @param {string} dbPath
 * @returns {string}
 */
function blobDirFor(dbPath) {
	return join(dirname(dbPath), "blobs");
}

/**
 * The unpacked bridge extension, when it sits next to the code (both the repo
 * and the packaged bundle carry `browser-extension/`). Resolved from this
 * module, so it works from any working directory; absent means the browser
 * simply opens without it.
 * @returns {string | undefined}
 */
function extensionDirFor() {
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
 * @returns {string | undefined}
 */
function prepareExtensionDir(apiPort) {
	const source = extensionDirFor();
	if (source === undefined) return undefined;
	// one copy per API port: two bc processes (a serve and a browser open)
	// would otherwise overwrite each other's engine URL in the same file
	const target = resolve("data", `extension-${apiPort}`);
	mkdirSync(target, { recursive: true });
	cpSync(source, target, { recursive: true });
	// JSON, not a module: a service worker cannot `import()` (and `fetch` of an
	// extension-internal file is the supported way to read it)
	writeFileSync(
		join(target, "config.json"),
		`${JSON.stringify({ engineUrl: `http://127.0.0.1:${apiPort}` }, null, "\t")}\n`,
		"utf8",
	);
	return target;
}

function usage() {
	console.log(`usage: bc <command>

commands:
  serve                     proxy + REST/WS API for the UI
      [--proxy-port 8080] [--api-port 8081] [--db data/proxy.sqlite]
      [--ui-dir ui/dist]    also serve a built UI from the API port
                            (the packaged bundle does this; dev uses Vite)
      [--oast-port 8085] [--oast-host 127.0.0.1] [--oast-base-url URL]
                            out-of-band listener for OAST callbacks; the base
                            URL is what payloads carry (env BC_OAST_BASE_URL)
  mcp                       MCP server (stdio) over the same project database
      [--db data/proxy.sqlite]
  browser open [url]        start the proxy + open an isolated Chrome for Testing
      [--proxy-port 8080]   proxy listen port (default 8080)
      [--db data/proxy.sqlite]  project database path
      [--cache-dir data/browsers]  Chrome for Testing cache
  project save -o <file>    export the project to a snapshot file
      [--db data/proxy.sqlite]
  project restore <file>    restore a snapshot over the project database
      [--db data/proxy.sqlite]`);
}

/**
 * The project subcommands: offline save/restore of the whole project
 * (flows, text, findings, macros, audit — plus the blob bodies inlined
 * into the snapshot file). Run with the engine stopped: a live writer
 * could produce a torn snapshot.
 */
function projectCommand() {
	const sub = args[1];
	const dbPath = flagValue("--db") ?? "data/proxy.sqlite";
	const blobDir = blobDirFor(dbPath);
	if (sub === "save") {
		const out = flagValue("-o") ?? snapshotFilename();
		const db = openDb(dbPath);
		const stats = exportProjectSnapshot(db, blobDir, out);
		db.close();
		console.log(
			`snapshot : ${out} (${stats.flows} flows, ${stats.blobs} blob bodies)`,
		);
		return;
	}
	if (sub === "restore") {
		const file = firstPositional(args.slice(2));
		if (file === undefined) {
			usage();
			process.exitCode = 1;
			return;
		}
		const stats = restoreProjectSnapshot(file, dbPath, blobDir);
		console.log(
			`restored : ${stats.flows} flows, ${stats.blobs} blob bodies -> ${dbPath}`,
		);
		return;
	}
	usage();
	process.exitCode = 1;
}

/** @param {string[]} argv @returns {string | undefined} */
function firstPositional(argv) {
	const rest = argv.filter(
		(a) =>
			!a.startsWith("-") && a !== flagValue("-o") && a !== flagValue("--db"),
	);
	return rest[0];
}

/** @param {string[]} argv @returns {string | undefined} */
function firstPositionalAfterBrowser(argv) {
	const rest = argv.filter(
		(a) =>
			a !== "open" &&
			!a.startsWith("--proxy-port") &&
			!a.startsWith("--db") &&
			!a.startsWith("--cache-dir") &&
			a !== flagValue("--proxy-port") &&
			a !== flagValue("--db") &&
			a !== flagValue("--cache-dir"),
	);
	return rest[0];
}

async function browserOpen() {
	const url =
		firstPositionalAfterBrowser(args.slice(1)) ?? "http://localhost:3000/";
	const proxyPort = Number(flagValue("--proxy-port") ?? 8080);
	const dbPath = flagValue("--db") ?? "data/proxy.sqlite";
	const cacheDir = flagValue("--cache-dir") ?? "data/browsers";

	const ca = await loadOrCreateCa("data/ca");
	const db = openDb(dbPath);
	const blobStore = new BlobStore(blobDirFor(dbPath));
	// `bc browser open` runs no API, so the extension points at the default
	// port: if a `bc serve` is running there, sink reports still land
	const extensionDir = prepareExtensionDir(8081);
	const proxy = await startProxyListener({
		port: proxyPort,
		db,
		ca,
		blobStore,
	});

	const { executablePath, downloaded } = await ensureChromeExecutable({
		cacheDir,
	});
	const spkiPin = computeSpkiPin(ca.certPem);
	const debugPort = await pickFreePort();
	const launched = launchBrowser({
		executablePath,
		spkiPin,
		proxy: { host: "127.0.0.1", port: proxy.port },
		url,
		debugPort,
		extensionDir,
	});

	// M7: attach the CDP session so flows correlate to tabs and
	// out-of-scope navigations are blocked; without it we simply run
	// with no tab context
	let recorder = null;
	try {
		recorder = await createBrowserRecorder({ db, debugPort });
	} catch (err) {
		console.log(
			`cdp      : unavailable (${/** @type {Error} */ (err).message})`,
		);
	}

	console.log(`proxy    : 127.0.0.1:${proxy.port}`);
	console.log(
		`cdp      : ${recorder === null ? "off" : `127.0.0.1:${debugPort}`}`,
	);
	console.log(`CA SPKI  : ${spkiPin}`);
	console.log(
		`browser  : ${executablePath}${downloaded ? " (just downloaded)" : ""}`,
	);
	console.log(
		`profile  : ${launched.profileDir} (removed when the browser closes)`,
	);
	console.log(`opened   : ${url}`);
	console.log("close the browser window to stop the proxy and clean up.");

	await launched.done;
	await recorder?.close();
	await proxy.close();
}

/** Starts the proxy + API pair shared by `bc serve` and the UI. */
async function serve() {
	const proxyPort = Number(flagValue("--proxy-port") ?? 8080);
	const apiPort = Number(flagValue("--api-port") ?? 8081);
	const dbPath = flagValue("--db") ?? "data/proxy.sqlite";
	// the packaged bundle ships a built UI and serves it from the API port;
	// in development Vite serves it instead and this stays unset
	const uiDir = flagValue("--ui-dir");
	// the OAST listener: where a target's out-of-band callbacks land
	const oastPort = Number(flagValue("--oast-port") ?? 8085);
	const oastHost = flagValue("--oast-host") ?? "127.0.0.1";
	const oastBaseUrl =
		flagValue("--oast-base-url") ?? process.env.BC_OAST_BASE_URL;

	const ca = await loadOrCreateCa("data/ca");
	const db = openDb(dbPath);
	const blobStore = new BlobStore(blobDirFor(dbPath));
	const intercept = new InterceptQueue();
	const hooks = new HookRegistry({ db });
	const intruder = new IntruderManager({
		db,
		blobStore,
		payloadDir: "data/payloads",
	});
	const scanner = new ScannerManager({ db, blobStore, hooks });
	// the extension copy the browser loads points at this process's API port
	const extensionDir = prepareExtensionDir(apiPort);
	// the OAST listener is its own server: a target has to reach it directly,
	// so it gets its own port (and optionally its own public base URL)
	const oast = new OastManager({
		db,
		port: oastPort,
		host: oastHost,
		...(oastBaseUrl === undefined ? {} : { baseUrl: oastBaseUrl }),
	});
	let oastHandle = null;
	try {
		oastHandle = await startOastServer({
			manager: oast,
			port: oastPort,
			host: oastHost,
		});
		oast.setPort(oastHandle.port);
	} catch (err) {
		// a busy port should not stop the proxy: OAST is opt-in evidence
		console.log(
			`oast     : disabled (${err instanceof Error ? err.message : String(err)})`,
		);
	}
	const proxy = await startProxyListener({
		port: proxyPort,
		db,
		ca,
		blobStore,
		intercept,
		hooks,
	});

	const spkiPin = computeSpkiPin(ca.certPem);
	/** @type {import("../browser/recorder.js").BrowserRecorder | null} */
	let activeBrowser = null;
	const api = createApiApp({
		db,
		blobStore,
		intercept,
		hooks,
		intruder,
		scanner,
		oast,
		browser: {
			open: async (openUrl) => {
				const { executablePath } = await ensureChromeExecutable({
					cacheDir: "data/browsers",
				});
				const debugPort = await pickFreePort();
				const launched = launchBrowser({
					executablePath,
					spkiPin,
					proxy: { host: "127.0.0.1", port: proxy.port },
					url: openUrl,
					debugPort,
					extensionDir,
				});
				void launched.done.then(async () => {
					const current = activeBrowser;
					activeBrowser = null;
					await current?.close();
				});
				try {
					activeBrowser = await createBrowserRecorder({
						db,
						debugPort,
					});
				} catch {
					activeBrowser = null; // proxy works, just no tab context
				}
				// the command-line URL is best-effort in Chromium — the startup
				// navigation may never run, so drive it over CDP for real
				if (openUrl !== undefined) {
					await activeBrowser?.navigate(openUrl).catch(() => {});
				}
				return {
					pid: launched.process.pid ?? -1,
					profileDir: launched.profileDir,
					debugPort,
				};
			},
			tabs: () => activeBrowser?.tabs() ?? [],
		},
		...(uiDir !== undefined ? { uiDir } : {}),
	});
	await api.listen({ port: apiPort, host: "127.0.0.1" });
	const apiAddr = api.server.address();
	const apiBound =
		typeof apiAddr === "object" && apiAddr !== null ? apiAddr.port : apiPort;

	console.log(`proxy : 127.0.0.1:${proxy.port}`);
	console.log(`api   : http://127.0.0.1:${apiBound} (REST + /v1/events)`);
	console.log(`CA SPKI: ${spkiPin}`);
	console.log("payloads: data/payloads");
	console.log(
		uiDir !== undefined
			? `UI: http://127.0.0.1:${apiBound} (serving ${uiDir})`
			: "UI: pnpm -C ui dev  (dev server proxies /v1 here)",
	);
	if (oastHandle !== null) {
		console.log(
			`oast  : ${oast.baseUrl} (callbacks land here; set BC_OAST_BASE_URL when the target cannot reach ${oastHost})`,
		);
	}
}

async function main() {
	if (command === "mcp") {
		const dbPath = flagValue("--db") ?? "data/proxy.sqlite";
		await runMcpServer({
			db: openDb(dbPath),
			blobStore: new BlobStore(blobDirFor(dbPath)),
		});
		return;
	}
	if (command === "serve") {
		await serve();
		return;
	}

	if (command === "browser") {
		if (args[1] !== "open") {
			usage();
			process.exitCode = 1;
			return;
		}
		await browserOpen();
		return;
	}
	if (command === "project") {
		projectCommand();
		return;
	}
	usage();
	if (command !== undefined) process.exitCode = 1;
}

await main();
