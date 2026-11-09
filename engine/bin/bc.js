#!/usr/bin/env node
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

function usage() {
	console.log(`usage: bc <command>

commands:
  serve                     proxy + REST/WS API for the UI
      [--proxy-port 8080] [--api-port 8081] [--db data/proxy.sqlite]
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
	const blobDir = "data/blobs";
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
	const blobStore = new BlobStore("data/blobs");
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

	const ca = await loadOrCreateCa("data/ca");
	const db = openDb(dbPath);
	const blobStore = new BlobStore("data/blobs");
	const intercept = new InterceptQueue();
	const hooks = new HookRegistry({ db });
	const intruder = new IntruderManager({
		db,
		blobStore,
		payloadDir: "data/payloads",
	});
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
	});
	await api.listen({ port: apiPort, host: "127.0.0.1" });
	const apiAddr = api.server.address();
	const apiBound =
		typeof apiAddr === "object" && apiAddr !== null ? apiAddr.port : apiPort;

	console.log(`proxy : 127.0.0.1:${proxy.port}`);
	console.log(`api   : http://127.0.0.1:${apiBound} (REST + /v1/events)`);
	console.log(`CA SPKI: ${spkiPin}`);
	console.log("payloads: data/payloads");
	console.log("UI: pnpm ui  (dev server proxies /v1 here)");
}

async function main() {
	if (command === "mcp") {
		const dbPath = flagValue("--db") ?? "data/proxy.sqlite";
		await runMcpServer({
			db: openDb(dbPath),
			blobStore: new BlobStore("data/blobs"),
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
