// Runtime-engine discovery for `bc mcp` (Phase 3 Stage 0.6).
//
// A live `bc serve` writes data/runtime/api-<port>.json with its PID, API
// URL, credential and project db path. `bc mcp` bridges stdio clients to a
// live engine that matches the project db it was asked about:
//   - stale records (dead PID, no/corrupt record) are ignored;
//   - a record for a different project db is ignored (wrong engine);
//   - an ambiguous selection (several live matches) requires an explicit
//     --port instead of guessing;
//   - an explicit --port that is not live is an error, never a silent
//     fallback to standalone (the caller asked for that engine).

import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import { readApiRuntimeState } from "./runtime.js";

/**
 * True when a PID names a live process. `signal 0` never touches the
 * process; EPERM still means "alive" (it exists, just not ours).
 * @param {unknown} pid
 */
export function pidAlive(pid) {
	if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
		return false;
	}
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return /** @type {NodeJS.ErrnoException} */ (err).code === "EPERM";
	}
}

/**
 * Windows path comparison is case-insensitive in practice.
 * @param {string} a
 * @param {string} b
 */
function sameDbPath(a, b) {
	const left = resolve(a);
	const right = resolve(b);
	return process.platform === "win32"
		? left.toLowerCase() === right.toLowerCase()
		: left === right;
}

/**
 * @typedef {Object} LiveEngine
 * @property {number} port
 * @property {number} pid
 * @property {string} engineUrl
 * @property {string} credential
 * @property {string} dbPath
 */

/**
 * Live engines whose runtime record matches the project db. Without
 * `dbPath` every live engine matches (the control surface is engine-level,
 * not project-level).
 * @param {{ dbPath?: string, runtimeDir?: string }} opts
 * @returns {LiveEngine[]}
 */
export function findLiveEngines(opts) {
	const dir = opts.runtimeDir;
	/** @type {LiveEngine[]} */
	const found = [];
	/** @type {string[]} */
	let names;
	try {
		names = readdirSync(dir ?? resolve("data/runtime"));
	} catch {
		return found; // no runtime directory — no engines
	}
	for (const name of names) {
		const match = /^api-(\d+)\.json$/.exec(name);
		if (match === null) continue;
		const port = Number(match[1]);
		const state = readApiRuntimeState(port, dir);
		if (state === null) continue; // corrupt/incomplete record
		// a record without dbPath cannot be matched to a project — skip it
		// rather than bridge `bc mcp` to an engine of unknown ownership
		if (state.dbPath === undefined) continue;
		if (!pidAlive(state.pid)) continue; // stale: the engine is gone
		if (opts.dbPath !== undefined && !sameDbPath(state.dbPath, opts.dbPath)) {
			continue;
		}
		found.push({
			port,
			pid: state.pid,
			engineUrl: state.engineUrl,
			credential: state.credential,
			dbPath: state.dbPath,
		});
	}
	return found;
}

/**
 * An Error carrying a machine-readable code (the CLI prints the message,
 * which starts with the code).
 * @param {string} code
 * @param {string} message
 * @returns {Error}
 */
function engineError(code, message) {
	// the code leads the message: the CLI prints the message verbatim
	const err = new Error(`${code}: ${message}`);
	/** @type {any} */ (err).code = code;
	return err;
}

/**
 * @typedef {Object} EngineSelection
 * @property {"bridge" | "standalone"} kind
 * @property {number} [port] - bridge only
 * @property {string} [engineUrl] - bridge only
 * @property {string} [credential] - bridge only
 */

/**
 * The engine selection for `bc mcp`.
 * @param {{ dbPath: string, port?: number, runtimeDir?: string }} opts
 * @returns {EngineSelection}
 * @throws {Error} with `code` = multiple-engines | engine-not-running |
 *   project-mismatch (the message names the code for the CLI)
 */
export function selectEngine(opts) {
	if (opts.port !== undefined) {
		const state = readApiRuntimeState(opts.port, opts.runtimeDir);
		if (state === null || !pidAlive(state.pid)) {
			throw engineError(
				"engine-not-running",
				`no live engine is registered for port ${opts.port} (data/runtime/api-${opts.port}.json is missing or stale)`,
			);
		}
		if (state.dbPath !== undefined && !sameDbPath(state.dbPath, opts.dbPath)) {
			throw engineError(
				"project-mismatch",
				`the engine on port ${opts.port} serves ${state.dbPath}, not ${resolve(opts.dbPath)}`,
			);
		}
		return {
			kind: "bridge",
			port: opts.port,
			engineUrl: state.engineUrl,
			credential: state.credential,
		};
	}
	const engines = findLiveEngines(opts);
	if (engines.length === 0) return { kind: "standalone" };
	if (engines.length > 1) {
		throw engineError(
			"multiple-engines",
			`${engines.length} live engines match this project db (ports ${engines.map((engine) => engine.port).join(", ")}); pass --port to pick one`,
		);
	}
	const only = /** @type {LiveEngine} */ (engines[0]);
	return {
		kind: "bridge",
		port: only.port,
		engineUrl: only.engineUrl,
		credential: only.credential,
	};
}
