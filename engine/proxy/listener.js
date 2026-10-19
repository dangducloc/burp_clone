import net from "node:net";
import { connectionWants } from "../http/model.js";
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
import { decodeText, storeBody } from "../store/blobs.js";
import { createFlow, finishFlow, recordFlowText } from "../store/repo.js";

/**
 * @typedef {Object} ProxyOptions
 * @property {number} port - 0 picks an ephemeral port
 * @property {string} [host] - bind address, defaults to 127.0.0.1
 * @property {import("better-sqlite3").Database} db - better-sqlite3 Database
 * @property {BatchWriter} [batchWriter] - defaults to a writer on `db`
 * @property {import("../store/blobs.js").BlobStore} [blobStore] - stores bodies over 256 KiB in
 *   content-addressed files; without one, oversized bodies are truncated inline
 * @property {number} [maxHeadBytes] - default 64 KiB
 * @property {number} [maxBodyBytes] - default 16 MiB; keep in sync with the blob store cap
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
 * sides in `flow` (head/body split, searchable text on finish), and supports
 * keep-alive.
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
	const blobStore = opts.blobStore ?? null;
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
				blobStore,
				onSettled: (keepAlive) => {
					exchange = null;
					if (keepAlive && !closed) pump();
				},
				maxHeadBytes,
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
	 * @param {{ db: ProxyOptions["db"], writer: BatchWriter, blobStore: import("../store/blobs.js").BlobStore | null, onSettled: (keepAlive: boolean) => void, maxHeadBytes: number, maxBodyBytes: number }} ctx
	 */
	constructor(client, req, rawRequest, ctx) {
		this.client = client;
		this.req = req;
		this.db = ctx.db;
		this.writer = ctx.writer;
		this.blobStore = ctx.blobStore;
		this.onSettled = ctx.onSettled;
		this.maxHeadBytes = ctx.maxHeadBytes;
		this.maxBodyBytes = ctx.maxBodyBytes;
		this.startedAt = Date.now();
		this.finished = false;
		this.holder = /** @type {{ id: number }} */ ({ id: -1 });
		this.reqHead = rawRequest.subarray(0, req.headEnd);
		this.reqBodyRaw = rawRequest.subarray(req.headEnd);
		this.storedReqLen = 0;
		this.targetHost = "unknown";
		this.targetPath = req.target ?? "";
		/** @type {Buffer[]} */
		this.resChunks = [];
		this.resBytes = 0;
		/** @type {import("../http/model.js").HttpHead | null} */
		this.resHead = null;
		this.resHeadIncomplete = false;
		this.upstreamClosed = false;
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

		this.targetHost = target.host;
		this.targetPath = target.path;
		const storedReq = storeBody(this.blobStore, this.reqBodyRaw);
		this.storedReqLen = storedReq.len;
		const holder = /** @type {{ id: number }} */ ({ id: -1 });
		this.holder = holder;
		this.writer.enqueue(() => {
			holder.id = createFlow(this.db, {
				source: "proxy",
				scheme: "http",
				host: target.host,
				port: target.port,
				method: this.req.method ?? "GET",
				target: target.path,
				httpVersion: this.req.version ?? null,
				reqHead: this.reqHead,
				reqBody: storedReq,
				inScope: false,
			});
		});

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
		let buf = this.resBuffer();
		/** @type {import("../http/model.js").HttpHead} */
		let res;
		for (;;) {
			if (this.resHead === null || this.resHeadIncomplete) {
				if (findHeadEnd(buf) === -1) {
					this.resHeadIncomplete = true;
					if (closed) {
						this.fail("response-head-incomplete");
						return;
					}
					if (buf.length > this.maxHeadBytes) {
						this.fail("response-head-too-large");
					}
					return;
				}
				this.resHeadIncomplete = false;
				this.resHead = parseResponse(buf);
			}
			res = /** @type {import("../http/model.js").HttpHead} */ (this.resHead);
			// Interim 1xx responses (100 Continue, 102, 103) carry no body —
			// the real head follows on the wire. Drop the interim bytes and
			// keep waiting; they are forwarded to the client but not stored.
			// 101 (protocol switch) is treated as the final head; M2 adds
			// WebSocket passthrough for what follows it.
			if (
				res.statusCode !== undefined &&
				res.statusCode >= 100 &&
				res.statusCode < 200 &&
				res.statusCode !== 101
			) {
				const rest = buf.subarray(res.headEnd);
				this.resChunks = rest.length > 0 ? [Buffer.from(rest)] : [];
				this.resBytes = rest.length;
				this.resHead = null;
				buf = this.resBuffer();
				continue;
			}
			break;
		}
		const total = this.resBytes;
		if (!responseComplete(res, total, closed)) {
			if (closed) {
				this.fail("upstream-closed-early");
				return;
			}
			if (total - res.headEnd > this.maxBodyBytes) {
				this.fail("response-too-large");
			}
			return;
		}
		this.finished = true;
		const resHead = buf.subarray(0, res.headEnd);
		const resBodyRaw = buf.subarray(res.headEnd);
		const storedRes = storeBody(this.blobStore, resBodyRaw);
		const status = res.statusCode;
		this.writer.enqueue(() => {
			finishFlow(this.db, this.holder.id, {
				state: "complete",
				status: Number.isFinite(status) ? status : null,
				durationMs: Date.now() - this.startedAt,
				resHead,
				resBody: storedRes,
			});
			this.recordText(resHead, resBodyRaw.subarray(0, storedRes.len));
		});
		const closeRequested =
			connectionWants(this.req.headers, "close") ||
			connectionWants(res.headers, "close");
		const keepAliveRequested =
			connectionWants(this.req.headers, "keep-alive") ||
			connectionWants(res.headers, "keep-alive");
		const http10 =
			this.req.version === "HTTP/1.0" || res.version === "HTTP/1.0";
		const keepAlive =
			res.bodyKind !== "until-close" &&
			!this.client.destroyed &&
			!closeRequested &&
			!(http10 && !keepAliveRequested);
		if (keepAlive) {
			this.upstream?.destroy();
			this.onSettled(true);
		} else {
			this.client.end();
			this.upstream?.destroy();
			this.onSettled(false);
		}
	}

	/**
	 * Writes the searchable text of this exchange to flow_text. Skipped when
	 * the flow row was never created (its id is still the -1 placeholder).
	 * @param {Buffer | null} resHead
	 * @param {Buffer | null} resBody
	 */
	recordText(resHead, resBody) {
		if (this.holder.id <= 0) return;
		recordFlowText(this.db, this.holder.id, {
			host: this.targetHost,
			target: this.targetPath,
			reqHeaders: decodeText(this.reqHead),
			resHeaders: decodeText(resHead),
			reqBody: decodeText(this.reqBodyRaw.subarray(0, this.storedReqLen)),
			resBody: decodeText(resBody),
		});
	}

	/** @param {string} reason */
	fail(reason) {
		if (this.finished) return;
		this.finished = true;
		const state = reason === "client-disconnect" ? "aborted" : "error";
		this.writer.enqueue(() => {
			finishFlow(this.db, this.holder.id, {
				state,
				error: reason,
				durationMs: Date.now() - this.startedAt,
			});
			this.recordText(null, null);
		});
		this.client.destroy();
		this.upstream?.destroy();
		this.onSettled(false);
	}

	/** @param {string} reason */
	respond400AndClose(reason) {
		this.finished = true;
		const storedReq = storeBody(this.blobStore, this.reqBodyRaw);
		this.storedReqLen = storedReq.len;
		const holder = /** @type {{ id: number }} */ ({ id: -1 });
		this.holder = holder;
		this.writer.enqueue(() => {
			holder.id = createFlow(this.db, {
				source: "proxy",
				scheme: "http",
				host: "unknown",
				port: 0,
				method: this.req.method ?? "",
				target: this.req.target ?? "",
				reqHead: this.reqHead,
				reqBody: storedReq,
				inScope: false,
			});
			finishFlow(this.db, holder.id, { state: "error", error: reason });
			this.recordText(null, null);
		});
		this.client.end(
			Buffer.from(
				"HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
			),
		);
		this.onSettled(false);
	}
}
