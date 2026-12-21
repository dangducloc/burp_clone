// Shared test helper: records one GET through the shared sender (explicit
// target, Stage 0.2) so tests exercise the real pipeline.
import { sendRaw } from "../../engine/pipeline/sender.js";

/**
 * @param {import("better-sqlite3").Database} db
 * @param {number} port
 * @param {string} path
 * @param {{ method?: string, host?: string }} [opts]
 */
export async function recordGet(db, port, path, opts = {}) {
	const method = opts.method ?? "GET";
	const host = opts.host ?? "127.0.0.1";
	const raw = Buffer.from(
		`${method} ${path} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`,
		"latin1",
	);
	return sendRaw({ db, raw, source: "repeater", scheme: "http", port });
}
