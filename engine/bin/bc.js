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
//
// When the browser closes in `bc browser open`, the profile is cleaned and
// the proxy stops.

const args = process.argv.slice(2);
const command = args[0];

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
      [--cache-dir data/browsers]  Chrome for Testing cache`);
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
	usage();
	if (command !== undefined) process.exitCode = 1;
}

await main();
