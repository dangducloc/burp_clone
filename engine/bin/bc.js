#!/usr/bin/env node
import { usage } from "./cli.js";
import {
	browserOpen,
	bundleCommand,
	caCommand,
	chainCommand,
	controlCommand,
	extensionCommand,
	mcpCommand,
	projectCommand,
	rolesCommand,
	serve,
} from "./commands/index.js";

// bc — burpclone command line.
//
//   bc serve [--proxy-port 8080] [--api-port 8081] [--db path]
//       proxy + REST/WS API in one process (pair with the UI's Open Browser)
//   bc mcp [--db path] [--port N]
//       MCP server: bridges to a live engine for this project db when one
//       is running, otherwise serves the same tool list standalone
//   bc browser open [url] [--proxy-port N] [--db path]
//       proxy + isolated Chrome for Testing in one command
//   bc ca export <file> [--ca-dir data/ca] [--force]
//       copy the public root CA cert for external tools (never the key)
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

// The .env file holds the engine's knobs (BC_OAST_BASE_URL, …) — load it
// before any command dispatch so `bc serve` / `bc mcp` pick them up without
// --env-file flags. Imports above have no env reads at module top level, and
// the config is read lazily at request time, so this ordering holds.
// A missing .env is fine (loadEnvFile throws); real environment variables
// were already set and are not overridden.
try {
	process.loadEnvFile(".env");
} catch {
	// no .env file — everything stays defaultable
}

async function main() {
	if (command === "mcp") {
		await mcpCommand(args);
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
	if (command === "ca") {
		caCommand(args);
		return;
	}
	if (command === "project") {
		projectCommand(args);
		return;
	}
	if (command === "control") {
		await controlCommand(args);
		return;
	}
	if (command === "extension") {
		await extensionCommand(args);
		return;
	}
	if (command === "chain") {
		await chainCommand(args);
		return;
	}
	if (command === "bundle") {
		await bundleCommand(args);
		return;
	}
	if (command === "roles") {
		await rolesCommand(args);
		return;
	}
	usage();
	if (command !== undefined) process.exitCode = 1;
}

await main();
