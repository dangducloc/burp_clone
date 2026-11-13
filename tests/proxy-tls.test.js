import crypto from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";
import { afterEach, describe, expect, it } from "vitest";
import { startProxyListener } from "../engine/proxy/listener.js";
import { loadOrCreateCa } from "../engine/proxy/tls/ca.js";
import { LeafCertCache } from "../engine/proxy/tls/certs.js";
import { listFlows, listWsMessages, openDb } from "../engine/store/repo.js";

/** @type {string[]} */
const tempDirs = [];

/** @type {Array<() => Promise<void>>} */
const cleanups = [];

afterEach(async () => {
	for (const c of cleanups.reverse()) await c();
	cleanups.length = 0;
	// maxRetries: Windows can hold a just-closed file for a moment
	for (const d of tempDirs) {
		rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
	tempDirs.length = 0;
});

/**
 * @param {import("node:events").EventEmitter} emitter
 * @param {string} event
 * @returns {Promise<void>}
 */
function onceEvent(emitter, event) {
	return new Promise((resolve) => {
		emitter.once(event, () => resolve(undefined));
	});
}

/** @returns {string} */
function tempDir() {
	const d = mkdtempSync(join(tmpdir(), "bc-tls-"));
	tempDirs.push(d);
	return d;
}

/**
 * @param {(sock: net.Socket) => void} onConnection
 * @returns {Promise<{ server: net.Server, port: number }>}
 */
async function listenServer(onConnection) {
	const server = net.createServer(onConnection);
	/** @type {Set<net.Socket>} */
	const sockets = new Set();
	server.on("connection", (sock) => {
		sockets.add(sock);
		sock.on("close", () => sockets.delete(sock));
	});
	await new Promise((resolve) =>
		server.listen(0, "127.0.0.1", () => resolve(undefined)),
	);
	const address = server.address();
	const port =
		typeof address === "object" && address !== null ? address.port : 0;
	cleanups.push(async () => {
		for (const s of sockets) s.destroy();
		await new Promise((resolve) => {
			server.close(() => resolve(undefined));
		});
	});
	return { server, port };
}

/**
 * HTTPS origin with its own CA + leaf (independent from the proxy CA).
 * @param {import("../engine/proxy/tls/ca.js").CaPair} ca
 * @param {string} host
 * @returns {Promise<{ port: number, leafCertPem: string }>}
 */
async function listenTlsOrigin(ca, host) {
	const cache = new LeafCertCache(ca);
	const leaf = await cache.forHost(host);
	/** @type {Set<net.Socket>} */
	const sockets = new Set();
	const server = tls.createServer(
		{ key: leaf.key, cert: leaf.cert },
		(sock) => {
			sockets.add(sock);
			sock.on("close", () => sockets.delete(sock));
			sock.on("data", (d) => {
				const text = d.toString("latin1");
				if (text.startsWith("GET")) {
					sock.write(
						Buffer.from(
							"HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\nOKAY",
							"latin1",
						),
					);
				}
			});
		},
	);
	await new Promise((resolve) =>
		server.listen(0, "127.0.0.1", () => resolve(undefined)),
	);
	const address = server.address();
	const port =
		typeof address === "object" && address !== null ? address.port : 0;
	cleanups.push(async () => {
		for (const s of sockets) s.destroy();
		await new Promise((resolve) => {
			server.close(() => resolve(undefined));
		});
	});
	return { port, leafCertPem: leaf.cert };
}

/**
 * @param {import("node:stream").Duplex} sock
 * @param {string} marker
 * @returns {Promise<string>}
 */
function readUntil(sock, marker) {
	return new Promise((resolve, reject) => {
		/** @type {Buffer[]} */
		const parts = [];
		/** @param {Buffer} d */
		const onData = (d) => {
			parts.push(d);
			const text = Buffer.concat(parts).toString("latin1");
			if (text.includes(marker)) {
				sock.removeListener("data", onData);
				sock.removeListener("error", onError);
				resolve(text);
			}
		};
		/** @param {Error} e */
		const onError = (e) => {
			reject(e);
		};
		sock.on("data", onData);
		sock.on("error", onError);
	});
}

/**
 * Full client round-trip: CONNECT → TLS to the proxy (trusting the proxy CA)
 * → origin-form GET → response bytes.
 * @param {number} proxyPort
 * @param {number} originPort
 * @param {string} caPem - proxy CA cert (the client trusts the MITM)
 * @returns {Promise<string>}
 */
async function httpsViaProxy(proxyPort, originPort, caPem) {
	const raw = net.connect(proxyPort, "127.0.0.1");
	cleanups.push(
		async () =>
			await new Promise((resolve) => {
				raw.destroy();
				resolve(undefined);
			}),
	);
	await onceEvent(raw, "connect");
	raw.write(
		`CONNECT 127.0.0.1:${originPort} HTTP/1.1\r\nHost: 127.0.0.1:${originPort}\r\n\r\n`,
	);
	const head = await readUntil(raw, "\r\n\r\n");
	if (!head.startsWith("HTTP/1.1 200")) {
		throw new Error(`CONNECT rejected: ${head.split("\r\n")[0]}`);
	}
	const tlsSock = tls.connect({
		socket: raw,
		servername: "127.0.0.1",
		ca: caPem,
		rejectUnauthorized: true,
	});
	await onceEvent(tlsSock, "secureConnect");
	tlsSock.write(
		"GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
	);
	const response = await readUntil(tlsSock, "OKAY");
	tlsSock.destroy();
	return response;
}

/** @param {Buffer[]} parts @param {string} text @returns {Promise<void>} */
function waitForText(parts, text) {
	return new Promise((resolve, reject) => {
		const start = Date.now();
		const timer = setInterval(() => {
			if (Buffer.concat(parts).toString("latin1").includes(text)) {
				clearInterval(timer);
				resolve(undefined);
			} else if (Date.now() - start > 5000) {
				clearInterval(timer);
				reject(new Error(`waitForText timeout: ${text}`));
			}
		}, 10);
	});
}

/**
 * @param {number} proxyPort
 * @param {number} originPort
 * @returns {Promise<net.Socket>} connected raw socket
 */
async function connectAndTunnel(proxyPort, originPort) {
	const raw = net.connect(proxyPort, "127.0.0.1");
	cleanups.push(
		async () =>
			await new Promise((resolve) => {
				raw.destroy();
				resolve(undefined);
			}),
	);
	await onceEvent(raw, "connect");
	raw.write(
		`CONNECT 127.0.0.1:${originPort} HTTP/1.1\r\nHost: 127.0.0.1:${originPort}\r\n\r\n`,
	);
	const head = await readUntil(raw, "\r\n\r\n");
	if (!head.startsWith("HTTP/1.1 200")) {
		throw new Error(`CONNECT rejected: ${head.split("\r\n")[0]}`);
	}
	return raw;
}

describe("HTTPS MITM", () => {
	it("intercepts CONNECT, presents a CA-signed leaf with correct SAN, records https flows with tls_info", async () => {
		const proxyCa = await loadOrCreateCa(tempDir());
		const originCa = await loadOrCreateCa(tempDir());
		const { port: originPort } = await listenTlsOrigin(originCa, "127.0.0.1");
		const db = openDb(":memory:");
		const proxy = await startProxyListener({ port: 0, db, ca: proxyCa });
		cleanups.push(proxy.close);

		const response = await httpsViaProxy(
			proxy.port,
			originPort,
			proxyCa.certPem,
		);
		expect(response).toContain("HTTP/1.1 200 OK");
		expect(response.endsWith("OKAY")).toBe(true);

		await new Promise((r) => setTimeout(r, 120));
		const flows = listFlows(db);
		expect(flows).toHaveLength(1);
		const flow = flows[0];
		expect(flow?.scheme).toBe("https");
		expect(flow?.host).toBe("127.0.0.1");
		expect(flow?.port).toBe(originPort);
		expect(flow?.method).toBe("GET");
		expect(flow?.target).toBe("/");
		expect(flow?.status).toBe(200);
		expect(flow?.res_body?.toString()).toBe("OKAY");
		const info = /** @type {Record<string, unknown>} */ (
			JSON.parse(/** @type {string} */ (flow?.tls_info))
		);
		expect(info.protocol).toContain("TLS");
		expect(info.sni).toBe("127.0.0.1");
	});

	it("serves 50 concurrent HTTPS connections stably", async () => {
		const proxyCa = await loadOrCreateCa(tempDir());
		const originCa = await loadOrCreateCa(tempDir());
		const { port: originPort } = await listenTlsOrigin(originCa, "127.0.0.1");
		const db = openDb(":memory:");
		const proxy = await startProxyListener({ port: 0, db, ca: proxyCa });
		cleanups.push(proxy.close);

		const responses = await Promise.all(
			Array.from({ length: 50 }, () =>
				httpsViaProxy(proxy.port, originPort, proxyCa.certPem),
			),
		);
		for (const r of responses) {
			expect(r.endsWith("OKAY")).toBe(true);
		}
		await new Promise((r) => setTimeout(r, 200));
		expect(listFlows(db).length).toBe(50);
	});

	it("tunnels no-MITM hosts untouched so the client sees the origin's real certificate", async () => {
		const proxyCa = await loadOrCreateCa(tempDir());
		const originCa = await loadOrCreateCa(tempDir());
		const { port: originPort, leafCertPem } = await listenTlsOrigin(
			originCa,
			"127.0.0.1",
		);
		const originLeaf = new crypto.X509Certificate(leafCertPem);
		const db = openDb(":memory:");
		const proxy = await startProxyListener({
			port: 0,
			db,
			ca: proxyCa,
			noMitmHosts: ["127.0.0.1"],
		});
		cleanups.push(proxy.close);

		const raw = await connectAndTunnel(proxy.port, originPort);
		const tlsSock = tls.connect({
			socket: raw,
			servername: "127.0.0.1",
			ca: originCa.certPem,
			rejectUnauthorized: true,
		});
		await onceEvent(tlsSock, "secureConnect");
		// the peer certificate is the origin's own leaf — fingerprints match;
		// a proxy-generated leaf would carry the proxy CA's signature instead
		expect(tlsSock.getPeerCertificate().fingerprint).toBe(
			originLeaf.fingerprint,
		);
		tlsSock.destroy();

		await new Promise((r) => setTimeout(r, 120));
		const events = /** @type {{ kind: string }[]} */ (
			db.prepare("SELECT kind FROM conn_event").all()
		);
		expect(events.map((e) => e.kind)).toContain("passthrough");
		// tunneled connections never create flows
		expect(listFlows(db)).toHaveLength(0);
	});

	it("logs deliberate TLS handshake failures to conn_event", async () => {
		const proxyCa = await loadOrCreateCa(tempDir());
		const db = openDb(":memory:");
		const proxy = await startProxyListener({ port: 0, db, ca: proxyCa });
		cleanups.push(proxy.close);

		const raw = await connectAndTunnel(proxy.port, 443);
		// garbage instead of a TLS ClientHello
		raw.write("THIS IS NOT TLS\r\n\r\n");
		await new Promise((r) => setTimeout(r, 250));
		const events = /** @type {{ kind: string, detail: string | null }[]} */ (
			db.prepare("SELECT kind, detail FROM conn_event").all()
		);
		expect(events.map((e) => e.kind)).toContain("tls_handshake_fail");
	});
});

describe("WebSocket passthrough", () => {
	it("tunnels ws upgrades byte-for-byte in both directions after the 101", async () => {
		const origin = await listenServer((sock) => {
			let upgraded = false;
			sock.on("data", (d) => {
				if (!upgraded) {
					upgraded = true;
					sock.write(
						Buffer.from(
							"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: zzz\r\n\r\n",
							"latin1",
						),
					);
					setTimeout(() => {
						if (!sock.destroyed) sock.write("server-hello");
					}, 20);
					return;
				}
				sock.write(d); // echo — raw tunnel behavior
			});
		});
		const db = openDb(":memory:");
		const proxy = await startProxyListener({ port: 0, db });
		cleanups.push(proxy.close);

		const client = net.connect(proxy.port, "127.0.0.1");
		cleanups.push(
			async () =>
				await new Promise((resolve) => {
					client.destroy();
					resolve(undefined);
				}),
		);
		/** @type {Buffer[]} */
		const parts = [];
		client.on("data", (d) => parts.push(/** @type {Buffer} */ (d)));
		client.write(
			Buffer.from(
				`GET ws://127.0.0.1:${origin.port}/socket HTTP/1.1\r\nHost: 127.0.0.1:${origin.port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`,
				"latin1",
			),
		);
		await waitForText(parts, "server-hello");
		client.write("client-ping");
		await waitForText(parts, "client-ping");
		client.destroy();

		await new Promise((r) => setTimeout(r, 150));
		const flow = listFlows(db)[0];
		expect(flow?.status).toBe(101);
		expect(flow?.state).toBe("complete");
		expect(flow?.res_head?.toString("latin1")).toContain(
			"101 Switching Protocols",
		);
		const events = /** @type {{ kind: string, flow_id: number | null }[]} */ (
			db.prepare("SELECT kind, flow_id FROM conn_event").all()
		);
		const upgrade = events.find((e) => e.kind === "ws_upgrade");
		expect(upgrade?.flow_id).toBe(flow?.id);
	});

	it("records both directions of an upgraded socket in the history", async () => {
		const origin = await listenServer((sock) => {
			let upgraded = false;
			sock.on("data", (d) => {
				if (!upgraded) {
					upgraded = true;
					sock.write(
						Buffer.from(
							"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: zzz\r\n\r\n",
							"latin1",
						),
					);
					return;
				}
				// one unmasked text frame back per frame received
				sock.write(wsTextFrame("from-origin", false));
				void d;
			});
		});
		const db = openDb(":memory:");
		const proxy = await startProxyListener({ port: 0, db });
		cleanups.push(proxy.close);

		const client = net.connect(proxy.port, "127.0.0.1");
		cleanups.push(
			async () =>
				await new Promise((resolve) => {
					client.destroy();
					resolve(undefined);
				}),
		);
		/** @type {Buffer[]} */
		const parts = [];
		client.on("data", (d) => parts.push(/** @type {Buffer} */ (d)));
		client.write(
			Buffer.from(
				`GET ws://127.0.0.1:${origin.port}/socket HTTP/1.1\r\nHost: 127.0.0.1:${origin.port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`,
				"latin1",
			),
		);
		await waitForText(parts, "101 Switching Protocols");
		client.write(wsTextFrame("from-client", true));
		// the echo proves the bytes crossed; the history is written on the
		// batch writer's own schedule
		await waitForText(parts, "from-origin");
		client.destroy();

		const flowId = await (async () => {
			for (let i = 0; i < 100; i++) {
				const flow = listFlows(db)[0];
				if (flow !== undefined && listWsMessages(db, flow.id).length >= 2) {
					return flow.id;
				}
				await new Promise((r) => setTimeout(r, 20));
			}
			return listFlows(db)[0]?.id ?? -1;
		})();
		const messages = listWsMessages(db, flowId);
		expect(
			messages.map((m) => [m.direction, m.payload?.toString("utf8")]),
		).toEqual([
			["client_to_server", "from-client"],
			["server_to_client", "from-origin"],
		]);
		expect(messages.every((m) => m.opcode === 1 && m.note === null)).toBe(true);
	});
});

/**
 * One WebSocket text frame. RFC 6455 makes clients mask and servers not, and
 * the reader has to handle both.
 * @param {string} text
 * @param {boolean} masked
 * @returns {Buffer}
 */
function wsTextFrame(text, masked) {
	const body = Buffer.from(text, "utf8");
	const header = Buffer.from([0x81, body.length | (masked ? 0x80 : 0)]);
	if (!masked) return Buffer.concat([header, body]);
	const mask = Buffer.from([0x11, 0x22, 0x33, 0x44]);
	const payload = Buffer.allocUnsafe(body.length);
	for (let i = 0; i < body.length; i++) {
		payload[i] = /** @type {number} */ (body[i]) ^ mask[i & 3];
	}
	return Buffer.concat([header, mask, payload]);
}
