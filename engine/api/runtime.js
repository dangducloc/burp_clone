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
 */

/** @param {number} port */
export function apiRuntimePath(port) {
	return resolve("data", "runtime", `api-${port}.json`);
}

/**
 * Writes runtime state atomically so a client never reads a partial secret.
 * @param {number} port
 * @param {import("./auth.js").ApiAuthOptions} auth
 * @returns {ApiRuntimeState}
 */
export function writeApiRuntimeState(port, auth) {
	const path = apiRuntimePath(port);
	mkdirSync(resolve("data", "runtime"), { recursive: true });
	/** @type {ApiRuntimeState} */
	const state = {
		pid: process.pid,
		startedAt: new Date().toISOString(),
		engineUrl: `http://127.0.0.1:${port}`,
		credential: auth.credential,
		bootstrapSecret: auth.bootstrapSecret,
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
 * @param {number} port
 * @returns {ApiRuntimeState | null}
 */
export function readApiRuntimeState(port) {
	try {
		const value = JSON.parse(readFileSync(apiRuntimePath(port), "utf8"));
		if (
			typeof value?.credential !== "string" ||
			typeof value?.bootstrapSecret !== "string" ||
			value.engineUrl !== `http://127.0.0.1:${port}`
		) {
			return null;
		}
		return value;
	} catch {
		return null;
	}
}
