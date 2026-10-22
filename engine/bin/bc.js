#!/usr/bin/env node
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	computeSpkiPin,
	ensureChromeExecutable,
	launchBrowser,
} from "../browser/launcher.js";
import { startProxyListener } from "../proxy/listener.js";
import { loadOrCreateCa } from "../proxy/tls/ca.js";
import { BlobStore } from "../store/blobs.js";
import { openDb } from "../store/repo.js";

// bc — burpclone command line.
//
//   bc browser open [url] [--proxy-port N] [--db path] [--cache-dir path]
//
// One command for the M3 done-when: starts the MITM proxy, then opens a
// fresh-profile Chrome for Testing pinned to the proxy CA. When the browser
// closes, the profile is cleaned and the proxy stops.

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
	const launched = launchBrowser({
		executablePath,
		spkiPin,
		proxy: { host: "127.0.0.1", port: proxy.port },
		url,
	});

	console.log(`proxy    : 127.0.0.1:${proxy.port}`);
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
	await proxy.close();
}

async function main() {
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
