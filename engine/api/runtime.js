// Per-run discovery for local clients (Vite, start.ps1, packaging and MV3).
// The file is owner-only where the platform supports POSIX modes. Credentials
// are never printed by the server or included in its log messages.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * @typedef {Object} ApiRuntimeState
 * @property {number} pid
 * @property {string} startedAt
 * @property {string} engineUrl
 * @property {string} credential
 * @property {string} bootstrapSecret
 * @property {string} [dbPath] - resolved project db path; written since
 *   Stage 0.6 so `bc mcp` can match a live engine to the project it was
 *   asked about. Older records lack it and are skipped by that match.
 */

/**
 * @param {number} port
 * @param {string} [runtimeDir] - the runtime directory itself; defaults to
 *   data/runtime (tests and embedders inject their own)
 */
export function apiRuntimePath(port, runtimeDir) {
	return resolve(runtimeDir ?? "data/runtime", `api-${port}.json`);
}

/**
 * Writes runtime state atomically so a client never reads a partial secret.
 * @param {number} port
 * @param {import("./auth.js").ApiAuthOptions} auth
 * @param {string} [dbPath] - the project db this engine serves (resolved)
 * @param {string} [runtimeDir]
 * @returns {ApiRuntimeState}
 */
export function writeApiRuntimeState(port, auth, dbPath, runtimeDir) {
	const path = apiRuntimePath(port, runtimeDir);
	mkdirSync(resolve(runtimeDir ?? "data/runtime"), { recursive: true });
	/** @type {ApiRuntimeState} */
	const state = {
		pid: process.pid,
		startedAt: new Date().toISOString(),
		engineUrl: `http://127.0.0.1:${port}`,
		credential: auth.credential,
		bootstrapSecret: auth.bootstrapSecret,
		...(dbPath === undefined ? {} : { dbPath: resolve(dbPath) }),
	};
	const temporary = `${path}.${process.pid}.tmp`;
	writeFileSync(temporary, `${JSON.stringify(state, null, "\t")}\n`, {
		encoding: "utf8",
		mode: 0o600,
	});
	renameSync(temporary, path);
	return state;
}

/**
 * Reads a complete runtime record, returning null for stale/corrupt state.
 * A record without `dbPath` (written before Stage 0.6) is still returned —
 * callers that must match a project db treat the missing field as a skip.
 * @param {number} port
 * @param {string} [runtimeDir]
 * @returns {ApiRuntimeState | null}
 */
export function readApiRuntimeState(port, runtimeDir) {
	try {
		const value = JSON.parse(
			readFileSync(apiRuntimePath(port, runtimeDir), "utf8"),
		);
		if (
			typeof value?.credential !== "string" ||
			typeof value?.bootstrapSecret !== "string" ||
			value.engineUrl !== `http://127.0.0.1:${port}`
		) {
			return null;
		}
		if (value.dbPath !== undefined && typeof value.dbPath !== "string") {
			return null;
		}
		return value;
	} catch {
		return null;
	}
}
