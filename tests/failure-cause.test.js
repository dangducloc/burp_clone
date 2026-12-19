// Phase 3 Stage 0.4 — every failed exchange (flow or conn_event) carries a
// typed cause next to its lifecycle state (I-16). `unknown` is allowed;
// an empty reason is not.
import net from "node:net";
import { describe, expect, it } from "vitest";
import {
	classifyFailure,
	suggestedActionFor,
} from "../engine/pipeline/failure_cause.js";
import { sendRaw } from "../engine/pipeline/sender.js";
import {
	addConnEvent,
	getFlow,
	listConnEvents,
	openDb,
} from "../engine/store/repo.js";

/** @param {string} s */
const buf = (s) => Buffer.from(s, "latin1");

/**
 * @param {import("better-sqlite3").Database} db
 */
function scopeAll(db) {
	db.prepare(
		"INSERT INTO scope_rule (kind, host_regex, path_regex, enabled, note) VALUES ('include', '.*', NULL, 1, '')",
	).run();
}

/**
 * @param {(sock: net.Socket) => void} onConnection
 * @returns {Promise<{ port: number, close: () => Promise<void> }>}
 */
async function origin(onConnection) {
	/** @type {Set<net.Socket>} */
	const sockets = new Set();
	const server = net.createServer((sock) => {
		sockets.add(sock);
		// a peer that resets mid-exchange is a fixture state, not a crash
		sock.on("error", () => {});
		sock.on("close", () => sockets.delete(sock));
		onConnection(sock);
	});
	await new Promise((resolve) =>
		server.listen(0, "127.0.0.1", () => resolve(undefined)),
	);
	const address = server.address();
	const port =
		typeof address === "object" && address !== null ? address.port : 0;
	return {
		port,
		close: () =>
			new Promise((resolve) => {
				// sockets from aborted/timed-out exchanges must not hold close()
				for (const s of sockets) s.destroy();
				server.close(() => resolve(undefined));
			}),
	};
}

describe("classifyFailure — one class each, plus precedence", () => {
	it("maps one fixture per cause", () => {
		/** @param {string} code @param {string} message */
		const err = (code, message) => Object.assign(new Error(message), { code });
		expect(classifyFailure(err("ENOTFOUND", "getaddrinfo ENOTFOUND x"))).toBe(
			"dns",
		);
		expect(classifyFailure(err("ECONNREFUSED", "connect ECONNREFUSED"))).toBe(
			"connect-refused",
		);
		expect(classifyFailure(err("EPROTO", "ssl handshake failed"))).toBe(
			"tls-handshake",
		);
		expect(
			classifyFailure(
				err("DEPTH_ZERO_SELF_SIGNED_CERT", "self signed certificate"),
			),
		).toBe("tls-verify");
		expect(classifyFailure(err("ECONNRESET", "socket hang up"))).toBe("reset");
		expect(classifyFailure(err("ETIMEDOUT", "connection timed out"))).toBe(
			"timeout",
		);
		expect(classifyFailure(new Error("proxy authentication required"))).toBe(
			"proxy-auth",
		);
		expect(classifyFailure(new Error("response-too-large"))).toBe("oversize");
		expect(classifyFailure(new Error("malformed-chunked-request"))).toBe(
			"malformed",
		);
		expect(classifyFailure(new Error("upstream-closed-early"))).toBe(
			"upstream-closed-early",
		);
		expect(classifyFailure(new Error("something odd happened"))).toBe(
			"unknown",
		);
	});

	it("engine terminal reasons win over the OS code of the same error", () => {
		const err = Object.assign(new Error("upstream-closed-early"), {
			code: "ETIMEDOUT",
		});
		expect(classifyFailure(err)).toBe("upstream-closed-early");
	});

	it("cert codes win over the generic tls-handshake bucket", () => {
		const err = Object.assign(new Error("ssl problem"), {
			code: "CERT_HAS_EXPIRED",
		});
		expect(classifyFailure(err)).toBe("tls-verify");
	});

	it("every cause has a non-empty suggested action", () => {
		for (const cause of [
			"dns",
			"connect-refused",
			"tls-handshake",
			"tls-verify",
			"reset",
			"timeout",
			"proxy-auth",
			"oversize",
			"malformed",
			"upstream-closed-early",
			"unknown",
		]) {
			expect(
				suggestedActionFor(/** @type {any} */ (cause)).length,
			).toBeGreaterThan(10);
		}
	});
});

describe("sendRaw flow causes", () => {
	it("connect-refused: dialing a closed port", async () => {
		const up = await origin(() => {});
		const port = up.port;
		await up.close(); // nothing listens anymore
		const db = openDb(":memory:");
		scopeAll(db);
		await expect(
			sendRaw({
				db,
				raw: buf(`GET /x HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`),
				scheme: "http",
				port,
			}),
		).rejects.toThrow(/ECONNREFUSED|refused/i);
		const flow = getFlow(db, 1);
		expect(flow?.state).toBe("error");
		expect(flow?.cause).toBe("connect-refused");
	});

	it("dns: a name that does not resolve", async () => {
		const db = openDb(":memory:");
		scopeAll(db);
		await expect(
			sendRaw({
				db,
				raw: buf("GET /x HTTP/1.1\r\nHost: nonexistent.invalid\r\n\r\n"),
				scheme: "http",
			}),
		).rejects.toThrow(/ENOTFOUND|getaddrinfo/i);
		expect(getFlow(db, 1)?.cause).toBe("dns");
	});

	it("timeout: an origin that never answers", async () => {
		const up = await origin(() => {}); // accepts, never writes
		try {
			const db = openDb(":memory:");
			scopeAll(db);
			await expect(
				sendRaw({
					db,
					raw: buf(`GET /x HTTP/1.1\r\nHost: 127.0.0.1:${up.port}\r\n\r\n`),
					scheme: "http",
					port: up.port,
					timeoutMs: 300,
				}),
			).rejects.toThrow(/timeout/i);
			const flow = getFlow(db, 1);
			expect(flow?.state).toBe("error");
			expect(flow?.cause).toBe("timeout");
		} finally {
			await up.close();
		}
	});

	it("upstream-closed-early: a Content-Length response cut short", async () => {
		const up = await origin((sock) => {
			sock.on("data", () => {
				// promises 100 bytes, delivers 6, closes
				sock.write(buf("HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\nshort"));
				sock.end();
			});
		});
		try {
			const db = openDb(":memory:");
			scopeAll(db);
			await expect(
				sendRaw({
					db,
					raw: buf(`GET /x HTTP/1.1\r\nHost: 127.0.0.1:${up.port}\r\n\r\n`),
					scheme: "http",
					port: up.port,
					timeoutMs: 3000,
				}),
			).rejects.toThrow(/upstream-closed-early/i);
			const flow = getFlow(db, 1);
			expect(flow?.state).toBe("error");
			expect(flow?.cause).toBe("upstream-closed-early");
		} finally {
			await up.close();
		}
	});

	it("aborted exchanges keep a null cause (cancel is not a transport failure)", async () => {
		const up = await origin(() => {});
		try {
			const db = openDb(":memory:");
			scopeAll(db);
			const controller = new AbortController();
			const pending = sendRaw({
				db,
				raw: buf(`GET /x HTTP/1.1\r\nHost: h\r\n\r\n`),
				scheme: "http",
				port: up.port,
				signal: controller.signal,
			});
			controller.abort();
			await expect(pending).rejects.toThrow();
			const flow = getFlow(db, 1);
			expect(flow?.state).toBe("aborted");
			expect(flow?.cause).toBeNull();
		} finally {
			await up.close();
		}
	});
});

describe("conn_event causes", () => {
	it("carries a typed cause on connection-level failures", () => {
		const db = openDb(":memory:");
		addConnEvent(db, {
			host: "lab.test",
			port: 443,
			kind: "tls_handshake_fail",
			detail: "certificate has expired",
			cause: classifyFailure(
				Object.assign(new Error("certificate has expired"), {
					code: "CERT_HAS_EXPIRED",
				}),
			),
		});
		const events = listConnEvents(db);
		expect(events).toHaveLength(1);
		expect(events[0]?.cause).toBe("tls-verify");
	});
});
