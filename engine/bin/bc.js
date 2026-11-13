#!/usr/bin/env node
import { runMcpServer } from "../api/mcp_server.js";
import { BlobStore } from "../store/blobs.js";
import { openDb } from "../store/repo.js";
import { blobDirFor, flagValue, usage } from "./cli.js";
import { browserOpen, projectCommand, serve } from "./commands/index.js";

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
//
// Each command lives in ./commands/ (the 400-line rule); this file only
// loads .env, parses the first word and dispatches.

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

async function main() {
	if (command === "mcp") {
		const dbPath = flagValue(args, "--db") ?? "data/proxy.sqlite";
		await runMcpServer({
			db: openDb(dbPath),
			blobStore: new BlobStore(blobDirFor(dbPath)),
		});
		return;
	}
	if (command === "serve") {
		await serve(args);
		return;
	}

	if (command === "browser") {
		if (args[1] !== "open") {
			usage();
			process.exitCode = 1;
			return;
		}
		await browserOpen(args);
		return;
	}
	if (command === "project") {
		projectCommand(args);
		return;
	}
	usage();
	if (command !== undefined) process.exitCode = 1;
}

await main();
