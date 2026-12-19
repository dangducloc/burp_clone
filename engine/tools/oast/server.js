/**
 * The OAST listener (post-MVP backlog).
 *
 * A target that fetches a payload URL lands here. The server answers every
 * request with the same inert reply — `text/plain`, a fixed body, no
 * reflection of the path, headers or body — and records what arrived, so the
 * callback is evidence without the listener ever becoming a reflector or an
 * open redirect that a third party could abuse.
 *
 * Everything it records is untrusted network input: the body is read up to a
 * cap and stored with its true length, header count is bounded, and nothing is
 * ever executed or echoed.
 */

import { createServer } from "node:http";
import { getFreeze } from "../../pipeline/kill.js";
import {
	OAST_MAX_BODY_BYTES,
	OAST_MAX_HEADERS,
	OAST_MAX_READ_BYTES,
} from "./manager.js";

/** What every callback gets back. Fixed, and harmless on purpose. */
export const OAST_RESPONSE_BODY = "burpclone-oast\n";

/**
 * @typedef {Object} OastServerHandle
 * @property {import("node:http").Server} server
 * @property {number} port
 * @property {() => Promise<void>} close
 */

/**
 * The token of a callback is the first path segment: payloads are
 * `/<token>` or `/<token>/anything?x=1`.
 * @param {string} url - `req.url`
 * @returns {string}
 */
export function tokenFromUrl(url) {
	const path = url.split("?")[0] ?? "";
	const first = path.split("/").filter((part) => part !== "")[0] ?? "";
	try {
		return decodeURIComponent(first).slice(0, 128);
	} catch {
		return first.slice(0, 128);
	}
}

/**
 * @param {object} opts
 * @param {import("./manager.js").OastManager} opts.manager
 * @param {number} [opts.port] - 0 picks an ephemeral port
 * @param {string} [opts.host] - bind address, defaults to 127.0.0.1
 * @param {number} [opts.maxBodyBytes]
 * @returns {Promise<OastServerHandle>}
 */
export async function startOastServer(opts) {
	const maxBody = opts.maxBodyBytes ?? OAST_MAX_BODY_BYTES;

	const server = createServer((req, res) => {
		/** @type {Buffer[]} */
		const chunks = [];
		let read = 0;
		let truncated = false;

		req.on("data", (chunk) => {
			const buf = /** @type {Buffer} */ (chunk);
			read += buf.length;
			if (read > OAST_MAX_READ_BYTES) {
				truncated = true;
				return; // keep draining, stop buffering
			}
			chunks.push(buf);
		});
		req.on("error", () => {
			// a client that dies mid-body is still worth recording
		});
		req.on("end", () => {
			const full = Buffer.concat(chunks);
			const body = full.subarray(0, maxBody);
			if (full.length > maxBody) truncated = true;
			try {
				opts.manager.record({
					token: tokenFromUrl(req.url ?? ""),
					remoteAddr: req.socket.remoteAddress ?? "",
					method: req.method ?? "",
					path: (req.url ?? "").slice(0, 4096),
					hostHeader: String(req.headers.host ?? "").slice(0, 256),
					headers: headerPairs(req),
					body: body.length === 0 ? null : body,
					bodyLen: full.length,
					truncated,
				});
			} catch (err) {
				// the reply stays the same either way: a target must not be able
				// to tell whether its callback was stored
				console.error(
					`[oast] failed to record a callback: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
			// Stage 1.4: the global freeze stops engine replies — the callback
			// is still recorded above (evidence never depends on the reply),
			// but the socket ends without an answer
			if (getFreeze(opts.manager.db)?.level === "global") {
				res.destroy();
				return;
			}
			res.writeHead(200, {
				"content-type": "text/plain; charset=utf-8",
				"content-length": Buffer.byteLength(OAST_RESPONSE_BODY),
				"cache-control": "no-store",
				"x-content-type-options": "nosniff",
			});
			res.end(OAST_RESPONSE_BODY);
		});
	});

	await new Promise((resolve) =>
		server.listen(opts.port ?? 0, opts.host ?? "127.0.0.1", () =>
			resolve(undefined),
		),
	);
	const address = server.address();
	const port =
		typeof address === "object" && address !== null ? address.port : 0;

	return {
		server,
		port,
		close: async () => {
			await new Promise((resolve) => {
				server.close(() => resolve(undefined));
			});
		},
	};
}

/**
 * The request headers as name/value pairs, capped. `rawHeaders` is used so a
 * repeated header keeps both values instead of collapsing into a joined one.
 * @param {import("node:http").IncomingMessage} req
 * @returns {Array<{ name: string, value: string }>}
 */
function headerPairs(req) {
	const raw = req.rawHeaders ?? [];
	const pairs = [];
	for (
		let i = 0;
		i + 1 < raw.length && pairs.length < OAST_MAX_HEADERS;
		i += 2
	) {
		pairs.push({
			name: String(raw[i] ?? "").slice(0, 128),
			value: String(raw[i + 1] ?? "").slice(0, 2048),
		});
	}
	return pairs;
}
