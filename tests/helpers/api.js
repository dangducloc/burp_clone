// Test API factory: production auth stays enabled, while Fastify injection gets
// the same non-browser bearer a real CLI client would send.
import { randomBytes } from "node:crypto";
import net from "node:net";
import { createApiApp } from "../../engine/api/rest.js";

export const TEST_API_CREDENTIAL =
	"test-api-credential-32-bytes-base64url-000000";
export const TEST_BOOTSTRAP_SECRET =
	"test-bootstrap-secret-32-bytes-base64url-000";

/**
 * @typedef {Omit<import("../../engine/api/rest_serialize.js").ApiAppOptions, "auth"> & {
 *   auth?: import("../../engine/api/auth.js").ApiAuthOptions
 * }} TestApiOptions
 */

/**
 * @param {TestApiOptions} opts
 * @returns {ReturnType<typeof createApiApp>}
 */
export function createApiTestApp(opts) {
	const auth = opts.auth ?? {
		credential: TEST_API_CREDENTIAL,
		bootstrapSecret: TEST_BOOTSTRAP_SECRET,
	};
	const app = createApiApp({ ...opts, auth });
	const inject = app.inject.bind(app);
	Object.assign(app, {
		inject: (
			/** @type {import("../../engine/node_modules/fastify/fastify.js").InjectOptions} */ options,
		) =>
			inject({
				...options,
				headers: {
					authorization: `Bearer ${auth.credential}`,
					...(options.headers ?? {}),
				},
			}),
	});
	return app;
}

/**
 * Real loopback HTTP request, used where Host/Origin behavior must not rely on
 * Fastify injection. The caller supplies every security-sensitive header.
 * @param {number} port
 * @param {{ method?: string, path?: string, headers?: Record<string, string>, body?: string }} options
 * @returns {Promise<{ status: number, headers: Record<string, string>, body: string }>}
 */
export function rawHttpRequest(port, options = {}) {
	return new Promise((resolve, reject) => {
		const socket = net.createConnection({ port, host: "127.0.0.1" });
		let response = Buffer.alloc(0);
		socket.on("connect", () => {
			const body = options.body ?? "";
			const headers = {
				host: `127.0.0.1:${port}`,
				connection: "close",
				...(body === ""
					? {}
					: { "content-length": String(Buffer.byteLength(body)) }),
				...(options.headers ?? {}),
			};
			const head = Object.entries(headers)
				.map(([name, value]) => `${name}: ${value}\r\n`)
				.join("");
			socket.write(
				`${options.method ?? "GET"} ${options.path ?? "/v1/flows"} HTTP/1.1\r\n${head}\r\n${body}`,
			);
		});
		socket.on("data", (/** @type {Buffer} */ chunk) => {
			response = Buffer.concat([response, chunk]);
		});
		socket.on("end", () => {
			const text = response.toString("latin1");
			const split = text.indexOf("\r\n\r\n");
			const lines = text.slice(0, split).split("\r\n");
			const status = Number(lines[0]?.split(" ")[1]);
			/** @type {Record<string, string>} */
			const headers = {};
			for (const line of lines.slice(1)) {
				const colon = line.indexOf(":");
				headers[line.slice(0, colon).toLowerCase()] = line
					.slice(colon + 1)
					.trim();
			}
			resolve({ status, headers, body: text.slice(split + 4) });
		});
		socket.on("error", reject);
	});
}

/**
 * Performs a raw WebSocket Upgrade and resolves with the response and any bytes
 * that arrived after its headers. The socket remains open on a 101 response.
 * @param {number} port
 * @param {Record<string, string>} [extraHeaders]
 */
export function webSocketUpgrade(port, extraHeaders = {}) {
	return new Promise((resolve, reject) => {
		const socket = net.createConnection({ port, host: "127.0.0.1" });
		let incoming = Buffer.alloc(0);
		const key = randomBytes(16).toString("base64");
		socket.on("connect", () => {
			const headers = {
				host: `127.0.0.1:${port}`,
				upgrade: "websocket",
				connection: "Upgrade",
				"sec-websocket-key": key,
				"sec-websocket-version": "13",
				...extraHeaders,
			};
			const head = Object.entries(headers)
				.map(([name, value]) => `${name}: ${value}\r\n`)
				.join("");
			socket.write(`GET /v1/events HTTP/1.1\r\n${head}\r\n`);
		});
		const onData = (/** @type {Buffer} */ chunk) => {
			incoming = Buffer.concat([incoming, chunk]);
			const end = incoming.indexOf("\r\n\r\n");
			if (end === -1) return;
			socket.off("data", onData);
			const head = incoming.subarray(0, end).toString("latin1");
			const status = Number(head.split("\r\n")[0]?.split(" ")[1]);
			// The events route sends hello immediately after upgrading. Wait for
			// that first frame before a test closes the socket, otherwise Fastify
			// can still be entering the websocket handler during shutdown.
			if (status === 101 && incoming.length === end + 4) return;
			resolve({
				status,
				socket,
				initial: incoming.subarray(end + 4),
			});
		};
		socket.on("data", onData);
		socket.on("error", reject);
	});
}

/** Sends a valid masked WebSocket close frame before finishing the socket.
 * @param {import("node:net").Socket} socket
 */
export function closeTestWebSocket(socket) {
	const mask = randomBytes(4);
	// FIN + close opcode, masked zero-length payload, four-byte masking key.
	socket.end(Buffer.from([0x88, 0x80, ...mask]));
}

/**
 * Minimal unmasked-server-frame reader for the event API tests.
 * @param {number} port
 * @param {Record<string, string>} [headers]
 */
export async function openTestWebSocket(port, headers = {}) {
	const upgraded = await webSocketUpgrade(port, headers);
	if (upgraded.status !== 101) {
		upgraded.socket.destroy();
		throw new Error(`websocket upgrade failed: ${upgraded.status}`);
	}
	/** @type {Array<(event: { data: string }) => void>} */
	const listeners = [];
	/** @type {Array<{ data: string }>} */
	const messages = [];
	let pending = upgraded.initial;
	const drain = () => {
		while (pending.length >= 2) {
			const first = pending[0] ?? 0;
			const second = pending[1] ?? 0;
			let length = second & 0x7f;
			let offset = 2;
			if (length === 126) {
				if (pending.length < 4) return;
				length = pending.readUInt16BE(2);
				offset = 4;
			} else if (length === 127) {
				if (pending.length < 10) return;
				const wide = pending.readBigUInt64BE(2);
				if (wide > BigInt(Number.MAX_SAFE_INTEGER))
					throw new Error("frame too large");
				length = Number(wide);
				offset = 10;
			}
			if (pending.length < offset + length) return;
			const opcode = first & 0x0f;
			const payload = pending.subarray(offset, offset + length);
			pending = pending.subarray(offset + length);
			if (opcode === 1) {
				const event = { data: payload.toString("utf8") };
				if (listeners.length === 0) messages.push(event);
				else for (const listener of listeners) listener(event);
			}
		}
	};
	upgraded.socket.on("data", (/** @type {Buffer} */ chunk) => {
		pending = Buffer.concat([pending, chunk]);
		drain();
	});
	return {
		addEventListener: (
			/** @type {string} */ type,
			/** @type {(event: { data: string }) => void} */ listener,
		) => {
			if (type !== "message") return;
			listeners.push(listener);
			drain();
			for (const event of messages.splice(0)) listener(event);
		},
		close: () => closeTestWebSocket(upgraded.socket),
	};
}
