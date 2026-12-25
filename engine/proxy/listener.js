import { randomUUID } from "node:crypto";
import net from "node:net";
import tls from "node:tls";
import { connectionWants, findHeader } from "../http/model.js";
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
import { classifyFailure } from "../pipeline/failure_cause.js";
import { applyRulesFraming } from "../pipeline/framing.js";
import { getFreeze, wireExchangeInflight } from "../pipeline/kill.js";
import { hasResponseRules } from "../pipeline/rules.js";
import { matchScope } from "../pipeline/scope.js";
import { BatchWriter } from "../store/batch_writer.js";
import { decodeText, storeBody } from "../store/blobs.js";
import { emitConnEvent, emitFlowEvent, emitWsMessage } from "../store/bus.js";
import {
	addConnEvent,
	addWsMessage,
	createFlow,
	finishFlow,
	listRules,
	listScopeRules,
	markFlowFidelity,
	recordFlowText,
	recordResponseHead,
} from "../store/repo.js";
import { hostNeedsPassthrough, parseConnectTarget } from "./connect.js";
import {
	answerResponseFramingRefusal,
	refuseRequestFraming,
	synthetic400,
	synthetic502,
	synthetic503Frozen,
} from "./exchange_synthetic.js";
import { createH2Bridge } from "./h2_bridge.js";
import { LeafCertCache } from "./tls/certs.js";
import { WsHistory } from "./ws_history.js";
import { isWebSocketUpgrade, negotiatedDeflate } from "./ws_passthrough.js";

/**
 * @typedef {Object} ProxyOptions
 * @property {number} port - 0 picks an ephemeral port
 * @property {string} [host] - bind address, defaults to 127.0.0.1
 * @property {import("better-sqlite3").Database} db - better-sqlite3 Database
 * @property {BatchWriter} [batchWriter] - defaults to a writer on `db`
 * @property {import("../store/blobs.js").BlobStore} [blobStore] - stores bodies over 256 KiB in
 *   content-addressed files; without one, oversized bodies are truncated inline
 * @property {import("./tls/ca.js").CaPair} [ca] - root CA enabling HTTPS MITM;
 *   without one, CONNECT requests are tunneled untouched
 * @property {string[]} [noMitmHosts] - hosts always tunneled (cert-pinning), empty default
 * @property {number} [maxHeadBytes] - default 64 KiB
 * @property {number} [maxBodyBytes] - default 16 MiB; keep in sync with the blob store cap
 * @property {number} [timeoutMs] - idle socket timeout, default 30000
 * @property {import("../pipeline/intercept.js").InterceptQueue} [intercept] - shared
 *   queue; when enabled, requests/responses are held for user action (M5)
 * @property {import("../pipeline/hooks.js").HookRegistry} [hooks] - observe-only
 *   on_request/on_response hooks (M12); fire-and-forget, never mutates traffic
 */

/**
 * @typedef {Object} ProxyHandle
 * @property {net.Server} server
 * @property {number} port - actual bound port
 * @property {() => Promise<void>} close
 */

/**
 * Starts the HTTP/1.1 forwarding proxy (M1 plaintext + M2 TLS MITM):
 * parses each client request leniently, forwards it to the origin
 * (absolute-form targets rewritten to origin-form), streams the response
 * back, records both raw sides in `flow` (head/body split, searchable text
 * on finish), supports keep-alive, MITMs CONNECT tunnels per SNI leaf
 * certificates, tunnels no-MITM/upgrade connections byte-for-byte, and logs
 * connection-level events to `conn_event`.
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
	const ca = opts.ca ?? null;
	const noMitmHosts = opts.noMitmHosts ?? [];
	const intercept = opts.intercept ?? null;
	const hooks = opts.hooks ?? null;
	const leafCache = ca !== null ? new LeafCertCache(ca) : null;
	/** @type {Set<net.Socket>} */
	const sockets = new Set();
	/** @type {Set<net.Socket>} */
	const upstreams = new Set();

	const h2 = createH2Bridge({
		db,
		blobStore,
		writer,
		maxBodyBytes,
		intercept,
		hooks,
	});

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

	/** @param {string} host @param {number} targetPort */
	function isSelfTarget(host, targetPort) {
		if (targetPort !== port) return false;
		const h = host.toLowerCase();
		return (
			h === "localhost" ||
			h === "127.0.0.1" ||
			h === "::1" ||
			h === "[::1]" ||
			h === "0.0.0.0" ||
			h === (opts.host ?? "127.0.0.1").toLowerCase()
		);
	}

	/**
	 * @param {string} kind
	 * @param {string | null} [detail]
	 * @param {string | null} [host]
	 * @param {number | null} [connPort]
	 * @param {number | null} [flowId]
	 * @param {import("../pipeline/failure_cause.js").FailureCause | null} [cause]
	 */
	function connEvent(
		kind,
		detail,
		host,
		connPort,
		flowId = null,
		cause = null,
	) {
		writer.enqueue(() => {
			addConnEvent(db, {
				host: host ?? "unknown",
				port: connPort ?? null,
				kind,
				detail: detail ?? null,
				flowId,
				cause,
			});
			emitConnEvent({
				host: host ?? "unknown",
				port: connPort,
				kind,
				detail: detail ?? null,
				...(cause !== null ? { cause } : {}),
			});
		});
	}

	/** @param {net.Socket} client */
	function handleClient(client) {
		client.setNoDelay(true);
		client.setTimeout(timeoutMs);
		client.on("timeout", () => {
			client.destroy();
		});
		client.on("error", () => {});
		client.on("close", () => {
			sockets.delete(client);
		});
		setupStream(client, { scheme: "http" });
	}

	/**
	 * One request pipeline over a stream (plaintext socket or MITM'd TLS
	 * socket). Buffers until a complete head arrives, then hands the message
	 * to an Exchange; CONNECT requests are intercepted before that.
	 * @param {net.Socket} stream
	 * @param {{ scheme: "http" | "https", tlsInfo?: import("./listener.js").TlsInfo | null, connectTarget?: { host: string, port: number } | null }} meta
	 */
	function setupStream(stream, meta) {
		/** @type {Buffer[]} */
		let chunks = [];
		let closed = false;
		/** @type {Exchange | { tunnelStarted: true, finished: false, tunnelFromClient(chunk: Buffer): void, onClientGone(): void } | null} */
		let exchange = null;

		/**
		 * @param {Buffer} chunk
		 */
		const onData = (chunk) => {
			if (exchange?.tunnelStarted) {
				exchange.tunnelFromClient(chunk);
				return;
			}
			chunks.push(chunk);
			pump();
		};
		stream.on("data", onData);
		stream.on("timeout", () => {
			stream.destroy();
		});
		stream.on("error", () => {});
		stream.on("close", () => {
			closed = true;
			if (exchange !== null && !exchange.finished) {
				exchange.onClientGone();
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
				if (data.length > maxHeadBytes) stream.destroy();
				return;
			}
			const req = parseRequest(data, { defaultBody: "none" });
			if ((req.method ?? "").toUpperCase() === "CONNECT") {
				exchange = handleConnectRequest(req, data, headEnd, stream, onData);
				return;
			}
			if (!requestComplete(req, data.length)) {
				if (req.end - req.headEnd > maxBodyBytes) stream.destroy();
				return;
			}
			const message = data.subarray(0, req.end);
			const leftover = data.subarray(req.end);
			chunks = leftover.length > 0 ? [Buffer.from(leftover)] : [];
			exchange = new Exchange(stream, req, message, {
				db,
				writer,
				blobStore,
				scheme: meta.scheme,
				tlsInfo: meta.tlsInfo ?? null,
				connectTarget: meta.connectTarget ?? null,
				isSelfTarget,
				intercept,
				hooks: hooks ?? undefined,
				idleTimeoutMs: timeoutMs,
				onSettled: (keepAlive) => {
					exchange = null;
					if (keepAlive && !closed) pump();
				},
				maxHeadBytes,
				maxBodyBytes,
				registerUpstream: (up) => {
					upstreams.add(up);
					up.on("close", () => upstreams.delete(up));
				},
				connEvent,
			});
			exchange.start();
		}
	}

	/**
	 * CONNECT handling. Returns the tunnel object that the stream's data/
	 * close handlers delegate to, or null when the request was rejected.
	 * The CONNECT exchange itself is not recorded as a flow — the inner
	 * flows carry the history; connection facts go to `conn_event`.
	 * @param {import("../http/model.js").HttpHead} req
	 * @param {Buffer} data - buffered client bytes (head + whatever followed)
	 * @param {number} headEnd
	 * @param {net.Socket} stream
	 * @param {(chunk: Buffer) => void} onData - the stream's data handler
	 * @returns {{ tunnelStarted: true, finished: false, tunnelFromClient(chunk: Buffer): void, onClientGone(): void } | null}
	 */
	function handleConnectRequest(req, data, headEnd, stream, onData) {
		const target = parseConnectTarget(req.target ?? "");
		if (target === null) {
			stream.end(
				Buffer.from(
					"HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
				),
			);
			return null;
		}
		const mitm =
			ca !== null &&
			leafCache !== null &&
			!hostNeedsPassthrough(target.host, noMitmHosts);
		if (!mitm) {
			const reason = ca === null ? "no-ca-configured" : "no-mitm-host-list";
			connEvent("passthrough", reason, target.host, target.port);
			return createRawTunnel(stream, target, data.subarray(headEnd));
		}
		const cache = /** @type {LeafCertCache} */ (leafCache);
		// MITM: answer the CONNECT, then become the TLS server for this socket.
		// The wrapper must own the socket before the ClientHello arrives — the
		// stream's data listener is removed in the same tick (no event can
		// interleave in between).
		stream.removeListener("data", onData);
		stream.write("HTTP/1.1 200 Connection Established\r\n\r\n");
		/** @type {tls.TLSSocket} */
		// both protocols are offered: a browser takes h2 and an HTTP/1.1 client
		// keeps working exactly as before (ADR-5 revision, ADR-19)
		const tlsSock = new tls.TLSSocket(stream, {
			isServer: true,
			ALPNProtocols: ["h2", "http/1.1"],
			SNICallback: (servername, cb) => {
				cache
					.forHost(servername)
					.then((pems) => {
						// serve the full chain (leaf + root CA) so clients can
						// validate up to the CA — required for SPKI pinning to
						// see the CA in the chain
						cb(
							null,
							tls.createSecureContext({
								key: pems.key,
								cert: `${pems.cert}\n${ca.certPem}`,
							}),
						);
					})
					.catch((e) => {
						connEvent(
							"tls_handshake_fail",
							`cert-gen: ${e instanceof Error ? e.message : String(e)}`,
							servername,
							target.port,
							null,
							classifyFailure(e),
						);
						cb(/** @type {Error} */ (e));
					});
			},
		});
		sockets.add(tlsSock);
		let secured = false;
		tlsSock.on("secure", () => {
			secured = true;
			const alpn = tlsSock.alpnProtocol || "";
			const sni =
				typeof tlsSock.servername === "string" ? tlsSock.servername : null;
			/** @type {import("./listener.js").TlsInfo} */
			const tlsInfo = {
				protocol: tlsSock.getProtocol() ?? null,
				cipher: tlsSock.getCipher()?.name ?? null,
				alpn: alpn === "" ? null : alpn,
				sni,
			};
			if (alpn === "h2") {
				// the browser wants h2: the bridge owns this socket from here.
				// The raw client socket rides along: its idle timeout is what an
				// intercept hold suspends (the bridge cannot reach it otherwise)
				h2.attach(tlsSock, {
					host: target.host,
					port: target.port,
					tlsInfo,
					clientSocket: stream,
					idleTimeoutMs: timeoutMs,
				});
				return;
			}
			if (alpn !== "" && alpn !== "http/1.1") {
				connEvent(
					"tls_handshake_fail",
					`alpn ${alpn} unsupported (h2 and HTTP/1.1 only)`,
					target.host,
					target.port,
					null,
					"tls-handshake",
				);
				tlsSock.destroy();
				return;
			}
			setupStream(tlsSock, { scheme: "https", tlsInfo, connectTarget: target });
		});
		tlsSock.on("error", (e) => {
			if (!secured) {
				connEvent(
					"tls_handshake_fail",
					e.message,
					typeof tlsSock.servername === "string"
						? tlsSock.servername
						: target.host,
					target.port,
					null,
					classifyFailure(e),
				);
			}
		});
		tlsSock.on("close", () => {
			sockets.delete(tlsSock);
		});
		return null;
	}

	/**
	 * Byte-for-byte CONNECT tunnel (no-MITM list, or no CA configured): the
	 * origin's real TLS is untouched, nothing is recorded beyond conn_event.
	 * @param {net.Socket} client
	 * @param {{ host: string, port: number }} target
	 * @param {Buffer} earlyBytes - client bytes that already followed the CONNECT head
	 */
	function createRawTunnel(client, target, earlyBytes) {
		const upstream = net.connect(target.port, target.host);
		upstream.setNoDelay(true);
		upstreams.add(upstream);
		upstream.on("close", () => upstreams.delete(upstream));
		let connected = false;
		let upstreamClosed = false;
		/** @type {Buffer[]} */
		const pending = earlyBytes.length > 0 ? [Buffer.from(earlyBytes)] : [];
		upstream.on("connect", () => {
			connected = true;
			client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
			for (const b of pending) upstream.write(b);
			pending.length = 0;
		});
		upstream.on("data", (chunk) => {
			if (!client.destroyed) client.write(/** @type {Buffer} */ (chunk));
		});
		upstream.on("close", () => {
			upstreamClosed = true;
			client.destroy();
		});
		upstream.on("error", () => {
			if (!upstreamClosed) {
				connEvent("passthrough", "upstream-error", target.host, target.port);
			}
			client.destroy();
		});
		// tunnels are long-lived (WebSocket, pinned TLS) — no idle timeout
		client.setTimeout(0);
		upstream.setTimeout(0);
		return {
			tunnelStarted: /** @type {const} */ (true),
			finished: /** @type {const} */ (false),
			/** @param {Buffer} chunk */
			tunnelFromClient(chunk) {
				if (connected && !upstream.destroyed) upstream.write(chunk);
				else pending.push(chunk);
			},
			onClientGone() {
				upstream.destroy();
			},
		};
	}

	return {
		server,
		port,
		close: () =>
			new Promise((resolve) => {
				h2.close();
				for (const s of sockets) s.destroy();
				for (const u of upstreams) u.destroy();
				writer.stop();
				server.close(() => resolve(undefined));
			}),
	};
}

/**
 * @typedef {Object} TlsInfo
 * @property {string | null} protocol
 * @property {string | null} cipher
 * @property {string | null} alpn
 * @property {string | null} sni
 */

/**
 * One request/response exchange over a client stream.
 */
class Exchange {
	/**
	 * @param {net.Socket} client
	 * @param {import("../http/model.js").HttpHead} req
	 * @param {Buffer} rawRequest - exact client bytes for this message
	 * @param {{ db: ProxyOptions["db"], writer: BatchWriter, blobStore: import("../store/blobs.js").BlobStore | null, scheme: "http" | "https", tlsInfo: TlsInfo | null, connectTarget: { host: string, port: number } | null, isSelfTarget: ((host: string, port: number) => boolean) | null, intercept: import("../pipeline/intercept.js").InterceptQueue | null, idleTimeoutMs: number, onSettled: (keepAlive: boolean) => void, maxHeadBytes: number, maxBodyBytes: number, registerUpstream?: (up: net.Socket) => void, connEvent?: (kind: string, detail: string | null, host: string | null, port: number | null, flowId?: number | null, cause?: import("../pipeline/failure_cause.js").FailureCause | null) => void, hooks?: import("../pipeline/hooks.js").HookRegistry }} ctx
	 */
	constructor(client, req, rawRequest, ctx) {
		this.client = client;
		this.req = req;
		this.db = ctx.db;
		this.writer = ctx.writer;
		this.blobStore = ctx.blobStore;
		this.scheme = ctx.scheme;
		this.tlsInfo = ctx.tlsInfo;
		this.connectTarget = ctx.connectTarget;
		this.isSelfTarget = ctx.isSelfTarget ?? null;
		this.intercept = ctx.intercept ?? null;
		this.bufferResponse = false;
		this.inScope = false;
		this.idleTimeoutMs = ctx.idleTimeoutMs;
		this.registerUpstream = ctx.registerUpstream ?? null;
		this.connEvent = ctx.connEvent ?? null;
		this.hooks = ctx.hooks ?? null;
		this.onSettled = ctx.onSettled;
		this.maxHeadBytes = ctx.maxHeadBytes;
		this.maxBodyBytes = ctx.maxBodyBytes;
		this.startedAt = Date.now();
		this.finished = false;
		this.holder = /** @type {{ id: number }} */ ({ id: -1 });
		// stable id for hook payloads — the flow row is written by the batch
		// writer, so its id may not exist yet when the request hook fires
		this.exchangeId = randomUUID();
		this.reqHead = rawRequest.subarray(0, req.headEnd);
		this.reqBodyRaw = rawRequest.subarray(req.headEnd);
		this.storedReqLen = 0;
		this.targetHost = "unknown";
		this.targetPath = req.target ?? "";
		/** @type {number | null} */
		this.targetPort = null;
		/** @type {Buffer | null} */
		this.tunnelResHead = null;
		this.tunnelMode = false;
		this.tunnelStarted = false;
		/** @type {WsHistory | null} */
		this.wsHistory = null;
		/** @type {Buffer[]} */
		this.resChunks = [];
		this.resBytes = 0;
		/** @type {import("../http/model.js").HttpHead | null} */
		this.resHead = null;
		this.resHeadIncomplete = false;
		this.upstreamClosed = false;
		/** @type {net.Socket | null} */
		this.upstream = null;
		// intercept items this exchange holds — dropped when the exchange
		// fails so the UI never shows a stale hold (Stage 0.3)
		/** @type {number[]} */
		this.heldInterceptIds = [];
		// Stage 1.4: kill switch — cuttable while running; the registry entry
		// leaves when the exchange settles
		wireExchangeInflight(this, ctx.onSettled);
	}

	/**
	 * Splits wire bytes into head and body at the blank line.
	 * @param {Buffer} bytes
	 * @returns {{ head: Buffer, body: Buffer }}
	 */
	static splitHeadBody(bytes) {
		const end = findHeadEnd(bytes);
		if (end === -1) return { head: bytes, body: Buffer.alloc(0) };
		return { head: bytes.subarray(0, end), body: bytes.subarray(end) };
	}

	/**
	 * Fires the hooks bound to `event` with the bytes that are about to (or
	 * just did) travel on the wire. No-op when no hooks are registered.
	 * @param {"on_request" | "on_response"} event
	 * @param {Buffer} wireBytes
	 * @param {{ host: string, port: number, path: string }} target
	 * @param {number | null} [status]
	 */
	dispatchHook(event, wireBytes, target, status = null) {
		if (this.hooks === null) return;
		const { head, body } = Exchange.splitHeadBody(wireBytes);
		this.hooks.dispatch(
			event,
			{
				flowId: this.holder.id >= 0 ? this.holder.id : null,
				exchangeId: this.exchangeId,
				scheme: this.scheme,
				host: target.host,
				port: target.port,
				method: this.req.method ?? "GET",
				target: target.path,
				...(status !== null ? { status } : {}),
				reqHead: event === "on_request" ? head : this.reqHead,
				...(event === "on_response" ? { resHead: head, resBody: body } : {}),
				...(event === "on_request" ? { reqBody: body } : {}),
			},
			this.connEvent ?? undefined,
		);
	}

	start() {
		// Inside a MITM'd tunnel the CONNECT authority is the destination of
		// record (browsers may send Host without a port); otherwise the
		// absolute-form target or Host header decides.
		const resolved = resolveTarget(this.req);
		/** @type {{ host: string, port: number, path: string } | null} */
		let target = resolved;
		if (this.connectTarget !== null) {
			target = {
				host: this.connectTarget.host,
				port: this.connectTarget.port,
				path: resolved === null ? (this.req.target ?? "/") : resolved.path,
			};
		}
		if (target === null) {
			synthetic400(this, "missing-target");
			return;
		}
		if (
			this.req.bodyKind === "chunked" &&
			findChunkedEnd(this.req.bodyRaw) < 0
		) {
			synthetic400(this, "malformed-chunked-request");
			return;
		}
		if (this.isSelfTarget?.(target.host, target.port)) {
			synthetic502(this, target, "self-loop");
			return;
		}
		// Stage 1.4: the global freeze refuses new proxied traffic
		if (getFreeze(this.db)?.level === "global") {
			synthetic503Frozen(this, target);
			return;
		}

		this.targetHost = target.host;
		this.targetPath = target.path;
		this.targetPort = target.port;
		this.tunnelMode = isWebSocketUpgrade(this.req);
		const storedReq = storeBody(this.blobStore, this.reqBodyRaw);
		this.storedReqLen = storedReq.len;
		const holder = /** @type {{ id: number }} */ ({ id: -1 });
		this.holder = holder;
		const inScope = matchScope(
			listScopeRules(this.db),
			target.host,
			target.path,
		);
		this.inScope = inScope;
		// M5 pipeline: capture -> scope -> match&replace -> intercept -> forward.
		// M&R auto-rules only ever touch in-scope traffic (ADR-9): rewriting an
		// out-of-scope request would modify a non-consenting system.
		const rules = inScope ? listRules(this.db) : [];
		const interceptOn = (this.intercept?.enabled ?? false) && !this.tunnelMode;
		this.bufferResponse = interceptOn || hasResponseRules(rules);
		this.writer.enqueue(() => {
			holder.id = createFlow(this.db, {
				source: "proxy",
				scheme: this.scheme,
				host: target.host,
				port: target.port,
				method: this.req.method ?? "GET",
				target: target.path,
				httpVersion: this.req.version ?? null,
				reqHead: this.reqHead,
				reqBody: storedReq,
				tlsInfo: this.tlsInfo === null ? null : JSON.stringify(this.tlsInfo),
				inScope,
				exchangeId: this.exchangeId,
			});
			emitFlowEvent({
				kind: "new",
				id: holder.id,
				scheme: this.scheme,
				host: target.host,
				port: target.port,
				method: this.req.method ?? "GET",
				target: target.path,
			});
		});

		// outgoing bytes: M&R first (chunked-framing aware, I-15), then the
		// intercept gate. A framing refusal never opens a socket to the origin.
		const ruled = applyRulesFraming(
			rules,
			"request",
			serializeForwardedRequest(this.req),
		);
		if (ruled.refused !== null) {
			refuseRequestFraming(this, ruled.refused, target);
			return;
		}
		if (ruled.fidelity === "reconstructed") {
			// the wire bytes diverge from the stored raw record — label it
			this.writer.enqueue(() => {
				markFlowFidelity(this.db, this.holder.id, "reconstructed");
			});
		}
		const outBytes = ruled.bytes;
		// M12 hooks: observe-only and dispatched *here* — after M&R (the bytes
		// the origin will really see) and before the request leaves the proxy.
		// The flow row is still queued in the batch writer, so flow_id may be
		// unknown; exchange_id joins the request and response events.
		this.dispatchHook("on_request", outBytes, target);
		if (interceptOn && this.intercept !== null) {
			// the hold may outlive the client idle timeout (auto-forward is
			// 30s too) — suspend it so the connection isn't killed mid-review
			this.client.setTimeout(0);
			const item = this.intercept.hold(
				"request",
				{
					host: target.host,
					port: target.port,
					method: this.req.method ?? "GET",
					target: target.path,
					scheme: this.scheme,
				},
				outBytes,
			);
			this.heldInterceptIds.push(item.id);
			item.settled.then((outcome) => {
				if (this.client.destroyed) return;
				if (outcome.action === "drop") {
					this.fail("dropped-in-intercept");
					return;
				}
				this.connectAndSend(target, outcome.raw);
			});
		} else {
			this.connectAndSend(target, outBytes);
		}
	}

	/**
	 * Opens the upstream connection and sends the (possibly edited) request
	 * bytes. Extracted so the intercept gate can delay the connection until
	 * the user releases the message.
	 * @param {{ host: string, port: number, path: string }} target
	 * @param {Buffer} outBytes
	 */
	connectAndSend(target, outBytes) {
		// For https flows the proxy itself is the TLS client to the origin
		// (SNI = real host when it is a name; IP destinations omit SNI per
		// RFC 6066). Origin certificate verification is optional in M2 and
		// not yet implemented — rejectUnauthorized is off by design.
		const upstream =
			this.scheme === "https"
				? tls.connect({
						host: target.host,
						port: target.port,
						servername: net.isIP(target.host) ? undefined : target.host,
						ALPNProtocols: ["http/1.1"],
						rejectUnauthorized: false,
					})
				: net.connect(target.port, target.host);
		this.upstream = upstream;
		if (this.registerUpstream !== null) this.registerUpstream(upstream);
		upstream.setNoDelay(true);
		upstream.setTimeout(30000);
		upstream.on("connect", () => {
			upstream.write(outBytes);
		});
		upstream.on("data", (chunk) => {
			if (this.tunnelStarted) {
				// WebSocket passthrough: the bytes are forwarded untouched; the
				// reader sees a copy for History
				this.wsHistory?.add("server_to_client", /** @type {Buffer} */ (chunk));
				if (!this.client.destroyed) {
					this.client.write(/** @type {Buffer} */ (chunk));
				}
				return;
			}
			this.resChunks.push(/** @type {Buffer} */ (chunk));
			this.resBytes += chunk.length;
			if (!this.bufferResponse && !this.client.destroyed)
				this.client.write(chunk);
			this.tryFinish(false);
		});
		upstream.on("end", () => {
			this.upstreamClosed = true;
			if (this.tunnelStarted) return;
			this.tryFinish(true);
		});
		upstream.on("close", () => {
			if (this.tunnelStarted && !this.finished) this.endTunnel(null);
		});
		upstream.on("error", (e) => {
			if (this.tunnelStarted) {
				this.endTunnel("upstream-error");
				return;
			}
			if (
				this.scheme === "https" &&
				this.connEvent !== null &&
				!this.finished
			) {
				this.connEvent(
					"tls_handshake_fail",
					`origin: ${e.message}`,
					this.targetHost,
					this.targetPort,
					null,
					classifyFailure(e),
				);
			}
			this.fail("upstream-error");
		});
		upstream.on("timeout", () => {
			upstream.destroy();
			if (this.tunnelStarted) {
				this.endTunnel("upstream-timeout");
				return;
			}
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
		// 101 Switching Protocols: the exchange becomes a raw tunnel; the
		// head is recorded now, the flow finishes when the tunnel ends.
		if (this.tunnelMode && res.statusCode === 101) {
			this.startWssTunnel(res, buf);
			return;
		}
		const total = this.resBytes;
		// Chunked bodies can span several upstream packets; the cached head
		// parsed bodyRaw from the bytes present then, so refresh it from the
		// accumulated buffer before asking whether the response is complete.
		if (res.bodyKind === "chunked") res.bodyRaw = buf.subarray(res.headEnd);
		if (!responseComplete(res, total, closed, this.req.method)) {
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
		// M5: response M&R runs before the record is frozen, so a reframed
		// response can be marked fidelity=reconstructed on the same row (I-15).
		const ruled = this.bufferResponse
			? applyRulesFraming(
					this.inScope ? listRules(this.db) : [],
					"response",
					buf,
				)
			: { bytes: buf, fidelity: /** @type {"raw"} */ ("raw"), refused: null };
		/** @type {() => void} */
		const finishComplete = () => {
			this.writer.enqueue(() => {
				finishFlow(this.db, this.holder.id, {
					state: "complete",
					status: Number.isFinite(status) ? status : null,
					durationMs: Date.now() - this.startedAt,
					resHead,
					resBody: storedRes,
					resContentType: findHeader(res.headers, "content-type"),
					// only a reframed RESPONSE upgrades fidelity; null keeps the
					// request-side mark (COALESCE)
					fidelity: ruled.fidelity === "reconstructed" ? "reconstructed" : null,
				});
				this.recordText(resHead, resBodyRaw.subarray(0, storedRes.len));
				emitFlowEvent({
					kind: "done",
					id: this.holder.id,
					state: "complete",
					status: Number.isFinite(status) ? status : null,
					length: storedRes.len,
				});
			});
		};
		if (ruled.refused !== null) {
			// the record keeps the origin's bytes; the client gets a synthetic
			// 502 and no rewritten bytes are delivered
			finishComplete();
			answerResponseFramingRefusal(this, ruled.refused);
			return;
		}
		finishComplete();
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
		const settle = () => {
			if (keepAlive) {
				this.upstream?.destroy();
				this.onSettled(true);
			} else {
				this.client.end();
				this.upstream?.destroy();
				this.onSettled(false);
			}
		};
		if (!this.bufferResponse) {
			// M12 hooks: the response goes out unmodified, so the hook sees
			// the raw bytes — dispatched before the client gets them
			this.dispatchHook(
				"on_response",
				buf,
				{
					host: this.targetHost,
					port: this.targetPort ?? 0,
					path: this.targetPath,
				},
				Number.isFinite(status) ? status : null,
			);
			settle();
			return;
		}
		// M5: response M&R (computed above, before the record froze) ->
		// intercept gate -> buffered delivery. Same scope gate as the request
		// side (ADR-9).
		const outRes = ruled.bytes;
		// M12 hooks: post-M&R bytes, before delivery
		this.dispatchHook(
			"on_response",
			outRes,
			{
				host: this.targetHost,
				port: this.targetPort ?? 0,
				path: this.targetPath,
			},
			Number.isFinite(status) ? status : null,
		);
		/** @param {Buffer} out */
		const deliver = (out) => {
			if (!this.client.destroyed) this.client.write(out);
			// re-arm the idle timeout suspended for the review window
			this.client.setTimeout(this.idleTimeoutMs);
			settle();
		};
		if (this.intercept?.enabled) {
			this.client.setTimeout(0);
			const item = this.intercept.hold(
				"response",
				{
					host: this.targetHost,
					port: this.targetPort,
					status: Number.isFinite(status) ? status : null,
				},
				outRes,
			);
			this.heldInterceptIds.push(item.id);
			item.settled.then((outcome) => {
				if (outcome.action === "drop") {
					this.client.destroy();
					this.onSettled(false);
					return;
				}
				deliver(outcome.raw);
			});
		} else {
			deliver(outRes);
		}
	}

	/**
	 * Switches the exchange into WebSocket passthrough after the 101 head.
	 * @param {import("../http/model.js").HttpHead} res
	 * @param {Buffer} buf
	 */
	startWssTunnel(res, buf) {
		this.tunnelStarted = true;
		this.tunnelResHead = buf.subarray(0, res.headEnd);
		this.client.setTimeout(0);
		this.upstream?.setTimeout(0);
		// read the frames for History; the bytes on the wire are untouched
		this.wsHistory = new WsHistory({
			deflate: negotiatedDeflate(this.tunnelResHead),
			onMessage: (message) => this.recordWsMessage(message),
		});
		this.writer.enqueue(() => {
			const id = this.holder.id;
			if (id <= 0) return;
			recordResponseHead(this.db, id, {
				status: res.statusCode ?? null,
				resHead: this.tunnelResHead,
			});
			addConnEvent(this.db, {
				host: this.targetHost,
				port: this.targetPort,
				kind: "ws_upgrade",
				flowId: id,
			});
		});
	}

	/**
	 * Ends a WebSocket passthrough tunnel. A clean end from either side is a
	 * complete exchange; only an upstream error is an error.
	 * @param {string | null} error
	 */
	endTunnel(error) {
		if (this.finished) return;
		this.finished = true;
		// inflating a deflate payload is asynchronous: let the queued messages
		// land before the reader's streams are released
		const history = this.wsHistory;
		if (history !== null) {
			void history.settled().then(() => {
				history.close();
			});
		}
		this.writer.enqueue(() => {
			finishFlow(this.db, this.holder.id, {
				state: error === null ? "complete" : "error",
				error,
				durationMs: Date.now() - this.startedAt,
			});
			this.recordText(this.tunnelResHead, null);
			emitFlowEvent({
				kind: "done",
				id: this.holder.id,
				state: error === null ? "complete" : "error",
				error: error ?? null,
			});
		});
		this.client.destroy();
		this.upstream?.destroy();
		this.onSettled(false);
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

	/**
	 * Client bytes during a WebSocket tunnel: pure forwarding, no buffering.
	 * @param {Buffer} chunk
	 */
	tunnelFromClient(chunk) {
		this.wsHistory?.add("client_to_server", chunk);
		if (this.upstream !== null && !this.upstream.destroyed) {
			this.upstream.write(chunk);
		}
	}

	/**
	 * Persists one WebSocket message of the upgraded flow. The message ids
	 * matter (they are the wire order), so the insert rides the batch writer
	 * like every other write; a message whose flow is gone is dropped there.
	 * @param {import("./ws_history.js").WsMessage} message
	 */
	recordWsMessage(message) {
		// the id is read inside the queued write: createFlow runs on the same
		// queue, and a frame can arrive before that callback has run
		this.writer.enqueue(() => {
			const id = this.holder.id;
			if (id <= 0) return;
			addWsMessage(this.db, {
				flowId: id,
				direction: message.direction,
				opcode: message.opcode,
				payload: message.payload,
				size: message.size,
				note: message.note,
				tsMs: message.ts_ms,
			});
			emitWsMessage({
				flow_id: id,
				direction: message.direction,
				opcode: message.opcode,
				size: message.size,
			});
		});
	}

	/**
	 * The client stream closed. During a WebSocket tunnel that is a normal
	 * end; otherwise it aborts the exchange.
	 */
	onClientGone() {
		if (this.tunnelStarted) {
			this.endTunnel(null);
			return;
		}
		this.fail("client-disconnect");
	}

	/** @param {string} reason */
	fail(reason) {
		if (this.finished) return;
		if (this.tunnelStarted) {
			// a client ending a WebSocket tunnel is a normal termination
			this.endTunnel(null);
			return;
		}
		this.finished = true;
		// surface the engine error in the UI: any held intercept item for this
		// exchange is released (dropped) instead of hanging until its timeout
		for (const id of this.heldInterceptIds) this.intercept?.drop(id);
		const state =
			reason === "client-disconnect" ||
			reason === "dropped-in-intercept" ||
			// Stage 1.4: the operator freeze cut it — never a transport failure
			reason === "frozen"
				? "aborted"
				: "error";
		this.writer.enqueue(() => {
			finishFlow(this.db, this.holder.id, {
				state,
				error: reason,
				// I-16: typed cause on every failed exchange; aborts keep null
				cause: state === "error" ? classifyFailure(reason) : null,
				durationMs: Date.now() - this.startedAt,
			});
			this.recordText(null, null);
			emitFlowEvent({
				kind: "done",
				id: this.holder.id,
				state,
				error: reason,
			});
		});
		this.client.destroy();
		this.upstream?.destroy();
		this.onSettled(false);
	}
}
