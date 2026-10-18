import net from "node:net";
import {
	findChunkedEnd,
	findHeadEnd,
	parseRequest,
	parseResponse,
	requestComplete,
	resolveTarget,
	responseComplete,
} from "../http/parser.js";
import { serializeForwardedRequest } from "../http/serializer.js";
import { BatchWriter } from "../store/batch_writer.js";
import { createFlow, finishFlow } from "../store/repo.js";

/**
 * @typedef {Object} ProxyOptions
 * @property {number} port - 0 picks an ephemeral port
 * @property {string} [host] - bind address, defaults to 127.0.0.1
 * @property {import("better-sqlite3").Database} db - better-sqlite3 Database
 * @property {BatchWriter} [batchWriter] - defaults to a writer on `db`
 * @property {number} [maxHeadBytes] - default 64 KiB
 * @property {number} [maxBodyBytes] - default 16 MiB
 * @property {number} [timeoutMs] - idle socket timeout, default 30000
 */

/**
 * @typedef {Object} ProxyHandle
 * @property {net.Server} server
 * @property {number} port - actual bound port
 * @property {() => Promise<void>} close
 */

/**
 * Starts the plaintext HTTP/1.1 forwarding proxy (M1 scope): parses each
 * client request leniently, forwards it to the origin (absolute-form targets
 * rewritten to origin-form), streams the response back, records both raw
 * sides in `flow`, and supports keep-alive.
 *
 * Safety defaults per ADR-9: empty scope records traffic with `in_scope = 0`.
 * @param {ProxyOptions} opts
 * @returns {Promise<ProxyHandle>}
 */
export async function startProxyListener(opts) {
	const db = opts.db;
	const writer = opts.batchWriter ?? new BatchWriter(db);
	const maxHeadBytes = opts.maxHeadBytes ?? 65536;
	const maxBodyBytes = opts.maxBodyBytes ?? 16 * 1024 * 1024;
	const timeoutMs = opts.timeoutMs ?? 30000;
	/** @type {Set<net.Socket>} */
	const sockets = new Set();

	const server = net.createServer((client) => {
		sockets.add(client);
		handleClient(client);
	});

	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(opts.port, opts.host ?? "127.0.0.1", () =>
			resolve(undefined),
		);
	});

	const address = server.address();
	const port =
		typeof address === "object" && address !== null ? address.port : opts.port;

	/** @param {net.Socket} client */
	function handleClient(client) {
		client.setNoDelay(true);
		client.setTimeout(timeoutMs);
		/** @type {Buffer[]} */
		let chunks = [];
		let closed = false;
		/** @type {Exchange | null} */
		let exchange = null;

		client.on("data", (chunk) => {
			chunks.push(/** @type {Buffer} */ (chunk));
			pump();
		});
		client.on("timeout", () => {
			client.destroy();
		});
		client.on("error", () => {});
		client.on("close", () => {
			closed = true;
			sockets.delete(client);
			if (exchange !== null && !exchange.finished) {
				exchange.fail("client-disconnect");
			}
		});

		/** @returns {Buffer} */
		function buffered() {
			return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
		}

		function pump() {
			if (exchange !== null) return;
			const data = buffered();
			if (data.length === 0) return;
			const headEnd = findHeadEnd(data);
			if (headEnd === -1) {
				if (data.length > maxHeadBytes) client.destroy();
				return;
			}
			const req = parseRequest(data, { defaultBody: "none" });
			if (!requestComplete(req, data.length)) {
				if (req.end - req.headEnd > maxBodyBytes) client.destroy();
				return;
			}
			const message = data.subarray(0, req.end);
			const leftover = data.subarray(req.end);
			chunks = leftover.length > 0 ? [Buffer.from(leftover)] : [];
			exchange = new Exchange(client, req, message, {
				db,
				writer,
				onSettled: (keepAlive) => {
					exchange = null;
					if (keepAlive && !closed) pump();
				},
				maxBodyBytes,
			});
			exchange.start();
		}
	}

	return {
		server,
		port,
		close: () =>
			new Promise((resolve) => {
				for (const s of sockets) s.destroy();
				writer.stop();
				server.close(() => resolve(undefined));
			}),
	};
}

/**
 * One request/response exchange over a client connection.
 */
class Exchange {
	/**
	 * @param {net.Socket} client
	 * @param {import("../http/model.js").HttpHead} req
	 * @param {Buffer} rawRequest - exact client bytes for this message
	 * @param {{ db: ProxyOptions["db"], writer: BatchWriter, onSettled: (keepAlive: boolean) => void, maxBodyBytes: number }} ctx
	 */
	constructor(client, req, rawRequest, ctx) {
		this.client = client;
		this.req = req;
		this.rawRequest = rawRequest;
		this.db = ctx.db;
		this.writer = ctx.writer;
		this.onSettled = ctx.onSettled;
		this.maxBodyBytes = ctx.maxBodyBytes;
		this.startedAt = Date.now();
		this.finished = false;
		this.holder = /** @type {{ id: number }} */ ({ id: -1 });
		/** @type {Buffer[]} */
		this.resChunks = [];
		this.resBytes = 0;
		/** @type {import("../http/model.js").HttpHead | null} */
		this.resHead = null;
		this.upstreamClosed = false;
		this.flowId = -1;
		/** @type {net.Socket | null} */
		this.upstream = null;
	}

	start() {
		const target = resolveTarget(this.req);
		if (target === null) {
			this.respond400AndClose("missing-target");
			return;
		}
		if (
			this.req.bodyKind === "chunked" &&
			findChunkedEnd(this.req.bodyRaw) < 0
		) {
			this.respond400AndClose("malformed-chunked-request");
			return;
		}

		const holder = /** @type {{ id: number }} */ ({ id: -1 });
		this.holder = holder;
		this.writer.enqueue(() => {
			holder.id = createFlow(this.db, {
				source: "proxy",
				scheme: "http",
				host: target.host,
				port: target.port,
				method: this.req.method ?? "GET",
				path: target.path,
				reqRaw: this.rawRequest,
				inScope: false,
			});
		});
		this.flowId = holder.id;

		const upstream = net.connect(target.port, target.host);
		this.upstream = upstream;
		upstream.setNoDelay(true);
		upstream.setTimeout(30000);
		upstream.on("connect", () => {
			upstream.write(serializeForwardedRequest(this.req));
		});
		upstream.on("data", (chunk) => {
			this.resChunks.push(/** @type {Buffer} */ (chunk));
			this.resBytes += chunk.length;
			if (!this.client.destroyed) this.client.write(chunk);
			this.tryFinish(false);
		});
		upstream.on("end", () => {
			this.upstreamClosed = true;
			this.tryFinish(true);
		});
		upstream.on("error", () => {
			this.fail("upstream-error");
		});
		upstream.on("timeout", () => {
			upstream.destroy();
			this.fail("upstream-timeout");
		});
	}

	/** @returns {Buffer} */
	resBuffer() {
		return this.resChunks.length === 1
			? this.resChunks[0]
			: Buffer.concat(this.resChunks);
	}

	/** @param {boolean} closed */
	tryFinish(closed) {
		if (this.finished) return;
		if (this.resHead === null) {
			this.resHead = parseResponse(this.resBuffer());
		}
		const total = this.resBytes;
		if (!responseComplete(this.resHead, total, closed)) {
			if (total - this.resHead.headEnd > this.maxBodyBytes) {
				this.fail("response-too-large");
			}
			return;
		}
		this.finished = true;
		const resRaw = Buffer.from(this.resBuffer());
		const status = this.resHead?.statusCode;
		this.writer.enqueue(() => {
			finishFlow(this.db, this.holder.id, {
				state: "complete",
				status: Number.isFinite(status) ? status : null,
				length: resRaw.length,
				durationMs: Date.now() - this.startedAt,
				resRaw,
			});
		});
		const keepAlive =
			this.req.version !== "HTTP/1.0" &&
			(this.resHead?.bodyKind ?? "until-close") !== "until-close" &&
			!this.client.destroyed;
		if (keepAlive) {
			this.upstream?.destroy();
			this.onSettled(true);
		} else {
			this.client.end();
			this.upstream?.destroy();
			this.onSettled(false);
		}
	}

	/** @param {string} reason */
	fail(reason) {
		if (this.finished) return;
		this.finished = true;
		this.writer.enqueue(() => {
			finishFlow(this.db, this.holder.id, {
				state: "error",
				error: reason,
				durationMs: Date.now() - this.startedAt,
			});
		});
		this.client.destroy();
		this.upstream?.destroy();
		this.onSettled(false);
	}

	/** @param {string} reason */
	respond400AndClose(reason) {
		this.finished = true;
		const holder = /** @type {{ id: number }} */ ({ id: -1 });
		this.holder = holder;
		this.writer.enqueue(() => {
			holder.id = createFlow(this.db, {
				source: "proxy",
				scheme: "http",
				host: "unknown",
				port: 0,
				method: this.req.method ?? "",
				path: this.req.target ?? "",
				reqRaw: this.rawRequest,
				inScope: false,
			});
			finishFlow(this.db, holder.id, { state: "error", error: reason });
		});
		this.client.end(
			Buffer.from(
				"HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
			),
		);
		this.onSettled(false);
	}
}
