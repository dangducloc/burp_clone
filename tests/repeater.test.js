import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";
import { afterEach, describe, expect, it } from "vitest";
import { createExecutionContext } from "../engine/pipeline/execution.js";
import { HookRegistry } from "../engine/pipeline/hooks.js";
import { readResponse } from "../engine/pipeline/send_io.js";
import {
	NetworkBudgetError,
	OutOfScopeError,
	sendRaw,
} from "../engine/pipeline/sender.js";
import { loadOrCreateCa } from "../engine/proxy/tls/ca.js";
import { LeafCertCache } from "../engine/proxy/tls/certs.js";
import { bus } from "../engine/store/bus.js";
import {
	addScopeRule,
	listAuditEntries,
	listFlows,
	openDb,
} from "../engine/store/repo.js";
import { createApiTestApp } from "./helpers/api.js";

/** @type {Array<() => Promise<void>>} */
const cleanups = [];
/** @type {string[]} */
const tempDirs = [];
afterEach(async () => {
	for (const c of cleanups.reverse()) await c();
	cleanups.length = 0;
});
afterEach(() => {
	for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
	tempDirs.length = 0;
});

/**
 * Origin that echoes the exact request bytes back in a header-safe way:
 * responds 200 with the request bytes as the body, or a scripted response.
 * @param {(seen: string, res: (head: string) => void) => void} [onSeen]
 * @returns {Promise<number>} port
 */
async function origin(onSeen) {
	const server = net.createServer((sock) => {
		/** @type {Buffer[]} */
		const seenChunks = [];
		sock.on("data", (d) => {
			seenChunks.push(/** @type {Buffer} */ (d));
			const seen = Buffer.concat(seenChunks).toString("latin1");
			if (seen.includes("\r\n\r\n")) {
				onSeen?.(seen, (head) => {
					sock.write(Buffer.from(head, "latin1"));
				});
			}
		});
	});
	await new Promise((resolve) =>
		server.listen(0, "127.0.0.1", () => resolve(undefined)),
	);
	cleanups.push(
		() => new Promise((resolve) => server.close(() => resolve(undefined))),
	);
	return /** @type {import("node:net").AddressInfo} */ (server.address()).port;
}

/** @param {import("better-sqlite3").Database} db */
function scopeAll(db) {
	addScopeRule(db, { kind: "include", hostRegex: ".*" });
}

describe("shared sender (M6, ADR-9 tier 2)", () => {
	it("sends an in-scope request and records a repeater flow", async () => {
		/** @type {string | undefined} */
		let seen;
		const port = await origin((s, res) => {
			seen = s;
			res("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
		});
		const db = openDb(":memory:");
		scopeAll(db);

		const raw = Buffer.from(
			`GET /x?a=1 HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUser-Agent: bc-repeater\r\n\r\n`,
			"latin1",
		);
		const result = await sendRaw({ scheme: "http", db, raw });
		expect(result.status).toBe(200);
		expect(result.resRaw.toString("latin1")).toContain("200 OK");
		expect(seen).toContain("GET /x?a=1 HTTP/1.1");
		expect(seen).toContain("User-Agent: bc-repeater");

		const flows = listFlows(db, { source: "repeater" });
		expect(flows).toHaveLength(1);
		expect(flows[0]?.state).toBe("complete");
		expect(flows[0]?.source).toBe("repeater");
		expect(flows[0]?.status).toBe(200);
		expect(flows[0]?.in_scope).toBe(1);
		expect(flows[0]?.method).toBe("GET");
		expect(flows[0]?.target).toBe("/x?a=1");
		expect(flows[0]?.req_head.toString("latin1")).toBe(
			`GET /x?a=1 HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUser-Agent: bc-repeater\r\n\r\n`,
		);
	});

	it("dispatches request and response hooks through the shared sender", async () => {
		const port = await origin((_seen, res) => {
			res("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
		});
		const db = openDb(":memory:");
		scopeAll(db);
		const hooks = new HookRegistry({ db });
		hooks.add({
			name: "request-watch",
			event: "on_request",
			url: "http://127.0.0.1:9/hook",
		});
		hooks.add({
			name: "response-watch",
			event: "on_response",
			url: "http://127.0.0.1:9/hook",
		});
		/** @type {Array<Record<string, any>>} */
		const seen = [];
		/** @param {Record<string, any>} payload */
		const listener = (payload) => seen.push(payload);
		bus.on("hook", listener);
		cleanups.push(async () => {
			bus.off("hook", listener);
		});
		const raw = Buffer.from(
			`GET /x HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`,
			"latin1",
		);
		await sendRaw({ scheme: "http", db, raw, hooks });
		expect(seen.map((event) => event.event)).toEqual([
			"on_request",
			"on_response",
		]);
	});

	it("hard-blocks out-of-scope targets and audits the attempt", async () => {
		let originSawAnything = false;
		const port = await origin(() => {
			originSawAnything = true;
		});
		const db = openDb(":memory:"); // no scope rule -> everything out of scope

		const raw = Buffer.from(
			`GET /x HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`,
			"latin1",
		);
		await expect(sendRaw({ scheme: "http", db, raw })).rejects.toThrow(
			OutOfScopeError,
		);
		expect(originSawAnything).toBe(false); // no connection was ever opened
		expect(listFlows(db)).toHaveLength(0); // nothing recorded either

		const audit = listAuditEntries(db, 10);
		expect(audit[0]?.action).toBe("send-blocked-out-of-scope");
		expect(audit[0]?.params).toContain(`"host":"127.0.0.1"`);
	});

	it("excludes beat includes: an exclude rule blocks the send", async () => {
		const port = await origin(() => {});
		const db = openDb(":memory:");
		scopeAll(db);
		addScopeRule(db, { kind: "exclude", hostRegex: "^127\\.0\\.0\\.1$" });

		const raw = Buffer.from(
			`GET /x HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`,
			"latin1",
		);
		await expect(sendRaw({ scheme: "http", db, raw })).rejects.toThrow(
			OutOfScopeError,
		);
	});

	it("completes HEAD and no-body responses without waiting for a body", async () => {
		for (const [method, status] of [
			["HEAD", 200],
			["GET", 204],
			["GET", 304],
		]) {
			const port = await origin((_seen, res) => {
				res(
					`HTTP/1.1 ${status} X\r\nContent-Length: 999\r\nConnection: keep-alive\r\n\r\n`,
				);
			});
			const db = openDb(":memory:");
			scopeAll(db);
			const result = await sendRaw({
				scheme: "http",
				db,
				raw: Buffer.from(
					`${method} /x HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`,
					"latin1",
				),
				timeoutMs: 500,
			});
			expect(result.status).toBe(status);
			expect(result.resRaw.toString("latin1")).toContain(`${status}`);
		}
	});

	it("skips interim 1xx before reading the final response", async () => {
		const port = await origin((_seen, res) => {
			res(
				"HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: keep-alive\r\n\r\nok",
			);
		});
		const db = openDb(":memory:");
		scopeAll(db);
		const result = await sendRaw({
			scheme: "http",
			db,
			raw: Buffer.from(
				`POST /x HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Length: 0\r\n\r\n`,
				"latin1",
			),
			timeoutMs: 2000,
		});
		expect(result.status).toBe(200);
		expect(result.resRaw.toString("latin1")).toBe(
			"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: keep-alive\r\n\r\nok",
		);
	});

	it("accepts valid chunk extensions", async () => {
		const port = await origin((_seen, res) => {
			res(
				"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: keep-alive\r\n\r\n4;ext=1\r\nWiki\r\n0\r\n\r\n",
			);
		});
		const db = openDb(":memory:");
		scopeAll(db);
		const result = await sendRaw({
			scheme: "http",
			db,
			raw: Buffer.from(
				`GET /x HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`,
				"latin1",
			),
			timeoutMs: 500,
		});
		expect(result.status).toBe(200);
		expect(result.resRaw.toString("latin1")).toContain("4;ext=1");
	});

	it("completes a chunked response spread across several packets", async () => {
		/** @type {boolean} */
		let sent = false;
		const port = await origin((_seen, res) => {
			if (sent) return;
			sent = true;
			res(
				"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: keep-alive\r\n\r\n5\r\nhello\r\n",
			);
			setTimeout(() => res("6\r\n world\r\n0\r\n\r\n"), 30);
		});
		const db = openDb(":memory:");
		scopeAll(db);
		const result = await sendRaw({
			scheme: "http",
			db,
			raw: Buffer.from(
				`GET /x HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`,
				"latin1",
			),
			timeoutMs: 1000,
		});
		expect(result.status).toBe(200);
		expect(result.resRaw.toString("latin1")).toContain(
			"6\r\n world\r\n0\r\n\r\n",
		);
	});

	it("enforces a hard response byte cap", async () => {
		const port = await origin((_seen, res) => {
			res(
				`HTTP/1.1 200 OK\r\nContent-Length: 128\r\nConnection: keep-alive\r\n\r\n${"a".repeat(128)}`,
			);
		});
		const client = net.connect(port, "127.0.0.1");
		client.write(
			Buffer.from(
				`GET /big HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`,
				"latin1",
			),
		);
		try {
			await expect(
				readResponse(client, Date.now() + 1000, undefined, {
					maxResponseBytes: 64,
				}),
			).rejects.toThrow("response-too-large");
		} finally {
			client.destroy();
		}
	});

	it("times out a connected origin that never answers", async () => {
		const port = await origin(() => {});
		const db = openDb(":memory:");
		scopeAll(db);
		await expect(
			sendRaw({
				scheme: "http",
				db,
				raw: Buffer.from(
					`GET /slow HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`,
					"latin1",
				),
				timeoutMs: 50,
			}),
		).rejects.toThrow("upstream-timeout");
		expect(listFlows(db)[0]?.state).toBe("error");
		expect(listFlows(db)[0]?.error).toBe("upstream-timeout");
	});

	it("sends malformed requests intact (done-when)", async () => {
		/** @type {string | undefined} */
		let seen;
		const port = await origin((s, res) => {
			seen = s;
			res("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n");
		});
		const db = openDb(":memory:");
		scopeAll(db);

		// declared content-length is a lie (999) and headers have odd spacing —
		// the sender must not "fix" any of it
		const raw = Buffer.from(
			`GET /x  HTTP/1.1\r\nHost:   127.0.0.1:${port}\r\nX-Weird: a   b\r\nContent-Length: 999\r\n\r\nshort`,
			"latin1",
		);
		const result = await sendRaw({ scheme: "http", db, raw });
		expect(result.status).toBe(400);
		expect(seen).toBe(raw.toString("latin1")); // byte-for-byte what the user wrote
	});

	it("follows redirects, one flow per hop linked by parent_flow_id", async () => {
		const port = await origin((seen, res) => {
			if (seen.includes("GET /first")) {
				res(
					"HTTP/1.1 302 Found\r\nLocation: /second\r\nContent-Length: 0\r\n\r\n",
				);
			} else {
				res("HTTP/1.1 200 OK\r\nContent-Length: 3\r\n\r\ndst");
			}
		});
		const db = openDb(":memory:");
		scopeAll(db);

		const raw = Buffer.from(
			`GET /first HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`,
			"latin1",
		);
		const result = await sendRaw({
			scheme: "http",
			db,
			raw,
			followRedirects: true,
		});
		expect(result.status).toBe(200);
		expect(result.hops).toHaveLength(2);

		const flows = listFlows(db, { source: "repeater" });
		expect(flows).toHaveLength(2);
		const [second, first] = [flows[0], flows[1]];
		expect(first?.target).toBe("/first");
		expect(first?.status).toBe(302);
		expect(second?.target).toBe("/second");
		expect(second?.parent_flow_id).toBe(first?.id);
	});

	it("charges the execution budget once per redirect hop", async () => {
		const port = await origin((seen, res) => {
			if (seen.includes("GET /first")) {
				res(
					"HTTP/1.1 302 Found\r\nLocation: /second\r\nContent-Length: 0\r\n\r\n",
				);
			} else {
				res("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
			}
		});
		const db = openDb(":memory:");
		scopeAll(db);
		const execution = createExecutionContext({
			source: "repeater",
			maxRequests: 1,
		});
		const raw = Buffer.from(
			`GET /first HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`,
			"latin1",
		);
		await expect(
			sendRaw({ scheme: "http", db, raw, followRedirects: true, execution }),
		).rejects.toThrow(NetworkBudgetError);
		expect(listFlows(db, { source: "repeater" })).toHaveLength(1);
		expect(execution.networkRequests).toBe(1);
		expect(
			listAuditEntries(db).some(
				(entry) => entry.action === "network-budget-exceeded",
			),
		).toBe(true);
	});

	it("strips credentials when a redirect changes the in-scope origin", async () => {
		/** @type {string | undefined} */
		let secondSeen;
		const secondPort = await origin((seen, res) => {
			secondSeen = seen;
			res("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
		});
		const firstPort = await origin((_seen, res) => {
			res(
				`HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:${secondPort}/second\r\nContent-Length: 0\r\n\r\n`,
			);
		});
		const db = openDb(":memory:");
		scopeAll(db);
		const raw = Buffer.from(
			`GET /first HTTP/1.1\r\nHost: 127.0.0.1:${firstPort}\r\nAuthorization: Bearer secret\r\nProxy-Authorization: Basic secret\r\nCookie: sid=secret\r\n\r\n`,
			"latin1",
		);
		const result = await sendRaw({
			scheme: "http",
			db,
			raw,
			followRedirects: true,
		});
		expect(result.status).toBe(200);
		expect(secondSeen).not.toContain("Authorization:");
		expect(secondSeen).not.toContain("Cookie:");
	});

	it("blocks a redirect hop that leaves scope", async () => {
		const port = await origin((_seen, res) => {
			res(
				"HTTP/1.1 302 Found\r\nLocation: http://evil.example/steal\r\nContent-Length: 0\r\n\r\n",
			);
		});
		const db = openDb(":memory:");
		scopeAll(db);
		addScopeRule(db, { kind: "exclude", hostRegex: "^evil\\.example$" });

		const raw = Buffer.from(
			`GET /first HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`,
			"latin1",
		);
		await expect(
			sendRaw({ scheme: "http", db, raw, followRedirects: true }),
		).rejects.toThrow(OutOfScopeError);
		// the in-scope first hop was still recorded
		expect(listFlows(db, { source: "repeater" })).toHaveLength(1);
	});

	it("without followRedirects a 302 is just returned", async () => {
		const port = await origin((_seen, res) => {
			res(
				"HTTP/1.1 302 Found\r\nLocation: /second\r\nContent-Length: 0\r\n\r\n",
			);
		});
		const db = openDb(":memory:");
		scopeAll(db);

		const raw = Buffer.from(
			`GET /first HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`,
			"latin1",
		);
		const result = await sendRaw({ scheme: "http", db, raw });
		expect(result.status).toBe(302);
		expect(result.hops).toHaveLength(1);
	});

	it("resolves a relative ../ Location against the current path", async () => {
		/** @type {string[]} */
		const seens = [];
		const port = await origin((seen, res) => {
			seens.push(seen);
			if (seen.includes("GET /a/b/c")) {
				res(
					"HTTP/1.1 302 Found\r\nLocation: ../up\r\nContent-Length: 0\r\n\r\n",
				);
			} else {
				res("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
			}
		});
		const db = openDb(":memory:");
		scopeAll(db);

		const raw = Buffer.from(
			`GET /a/b/c HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`,
			"latin1",
		);
		const result = await sendRaw({
			scheme: "http",
			db,
			raw,
			followRedirects: true,
		});
		expect(result.status).toBe(200);
		// ../up climbs one segment from /a/b/c -> /a/up (not the literal /../up)
		expect(seens[1]).toContain("GET /a/up HTTP/1.1");

		const flows = listFlows(db, { source: "repeater" });
		expect(flows[0]?.target).toBe("/a/up");
	});

	it("keeps the path on a query-only Location", async () => {
		/** @type {string[]} */
		const seens = [];
		const port = await origin((seen, res) => {
			seens.push(seen);
			if (seen.includes("GET /search?q=1")) {
				res(
					"HTTP/1.1 302 Found\r\nLocation: ?q=2\r\nContent-Length: 0\r\n\r\n",
				);
			} else {
				res("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
			}
		});
		const db = openDb(":memory:");
		scopeAll(db);

		const raw = Buffer.from(
			`GET /search?q=1 HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`,
			"latin1",
		);
		const result = await sendRaw({
			scheme: "http",
			db,
			raw,
			followRedirects: true,
		});
		expect(result.status).toBe(200);
		expect(seens[1]).toContain("GET /search?q=2 HTTP/1.1");
	});

	it("carries the https scheme into a relative redirect hop", {
		timeout: 20000,
	}, async () => {
		let plainSeen = false;
		await origin((_seen, _res) => {
			plainSeen = true;
		});
		const tlsPort = await tlsOrigin("127.0.0.1", (seen) =>
			seen.includes("GET /first")
				? "HTTP/1.1 302 Found\r\nLocation: /second\r\nContent-Length: 0\r\n\r\n"
				: "HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n",
		);
		const db = openDb(":memory:");
		scopeAll(db);

		// a captured https flow (bare Host, scheme hint): the relative Location
		// must resolve to https — previously hop 2 went plaintext at the TLS port
		const raw = Buffer.from(
			"GET /first HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
			"latin1",
		);
		const result = await sendRaw({
			db,
			raw,
			scheme: "https",
			port: tlsPort,
			followRedirects: true,
		});
		expect(result.status).toBe(200);
		expect(plainSeen).toBe(false); // hop 2 never leaked to plaintext

		const flows = listFlows(db, { source: "repeater" });
		expect(flows).toHaveLength(2);
		const [second, first] = [flows[0], flows[1]];
		expect(first?.scheme).toBe("https");
		expect(second?.scheme).toBe("https");
		expect(second?.parent_flow_id).toBe(first?.id);
	});

	it("keeps the method and body on a 307 (PATCH body survives)", async () => {
		/** @type {string[]} */
		const seens = [];
		const port = await origin((seen, res) => {
			seens.push(seen);
			// trailing space keeps /doc!edit from matching the redirect leg
			if (seen.includes("PATCH /doc ")) {
				res(
					"HTTP/1.1 307 Temporary Redirect\r\nLocation: /doc!edit\r\nContent-Length: 0\r\n\r\n",
				);
			} else {
				res("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
			}
		});
		const db = openDb(":memory:");
		scopeAll(db);

		const raw = Buffer.from(
			`PATCH /doc HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\nContent-Length: 13\r\n\r\n{"edit":true}`,
			"latin1",
		);
		const result = await sendRaw({
			scheme: "http",
			db,
			raw,
			followRedirects: true,
		});
		expect(result.status).toBe(200);
		// method AND body survive the 307 — previously the body was dropped
		expect(seens[1]).toContain("PATCH /doc!edit HTTP/1.1");
		expect(seens[1]).toContain('{"edit":true}');
		expect(seens[1]).toContain("Content-Length: 13");
	});

	it("stops on a redirect loop instead of burning the hop budget", async () => {
		let hits = 0;
		const port = await origin((_seen, res) => {
			hits++;
			res("HTTP/1.1 302 Found\r\nLocation: /loop\r\nContent-Length: 0\r\n\r\n");
		});
		const db = openDb(":memory:");
		scopeAll(db);

		const raw = Buffer.from(
			`GET /loop HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`,
			"latin1",
		);
		const result = await sendRaw({
			scheme: "http",
			db,
			raw,
			followRedirects: true,
		});
		expect(result.status).toBe(302);
		// /loop -> /loop repeats: the second visit to the same target stops the
		// chain (previously all 9 requests of the budget went out)
		expect(result.hops).toHaveLength(2);
		expect(hits).toBe(2);
	});

	it("an unresolvable Location ends the chain instead of crashing", async () => {
		const port = await origin((_seen, res) => {
			res(
				"HTTP/1.1 302 Found\r\nLocation: http://\r\nContent-Length: 0\r\n\r\n",
			);
		});
		const db = openDb(":memory:");
		scopeAll(db);

		const raw = Buffer.from(
			`GET /first HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`,
			"latin1",
		);
		// previously `new URL("http://")` threw a TypeError out of sendRaw
		const result = await sendRaw({
			scheme: "http",
			db,
			raw,
			followRedirects: true,
		});
		expect(result.status).toBe(302);
		expect(result.hops).toHaveLength(1);
	});

	it("replays Set-Cookie on the next hop only with the cookie jar on", async () => {
		/** @type {string[]} */
		const seens = [];
		const port = await origin((seen, res) => {
			seens.push(seen);
			if (seen.includes("GET /login")) {
				res(
					"HTTP/1.1 302 Found\r\nLocation: /app\r\nSet-Cookie: SID=abc; Path=/\r\nContent-Length: 0\r\n\r\n",
				);
			} else {
				res("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
			}
		});
		const db = openDb(":memory:");
		scopeAll(db);

		const raw = Buffer.from(
			`GET /login HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`,
			"latin1",
		);
		await sendRaw({ scheme: "http", db, raw, followRedirects: true });
		// jar off (default): hop 2 goes out without the session cookie
		expect(seens[1]).not.toContain("Cookie:");

		await sendRaw({
			scheme: "http",
			db,
			raw,
			followRedirects: true,
			cookieJar: true,
		});
		// jar on: the Set-Cookie of hop 1 rides on hop 2
		expect(seens[3]).toContain("Cookie: SID=abc");
	});

	it("seeds the jar from the request's own Cookie header", async () => {
		/** @type {string[]} */
		const seens = [];
		const port = await origin((seen, res) => {
			seens.push(seen);
			if (seen.includes("GET /login")) {
				res(
					"HTTP/1.1 302 Found\r\nLocation: /app\r\nSet-Cookie: SID=x; Path=/\r\nContent-Length: 0\r\n\r\n",
				);
			} else {
				res("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
			}
		});
		const db = openDb(":memory:");
		scopeAll(db);

		const raw = Buffer.from(
			`GET /login HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nCookie: U=me\r\n\r\n`,
			"latin1",
		);
		await sendRaw({
			scheme: "http",
			db,
			raw,
			followRedirects: true,
			cookieJar: true,
		});
		// the user's own cookie AND the server-issued one, merged
		expect(seens[1]).toContain("Cookie: U=me; SID=x");
	});

	it("does not replay a Secure cookie over plaintext http", async () => {
		/** @type {string[]} */
		const seens = [];
		const port = await origin((seen, res) => {
			seens.push(seen);
			if (seen.includes("GET /login")) {
				res(
					"HTTP/1.1 302 Found\r\nLocation: /app\r\nSet-Cookie: S=1; Secure\r\nContent-Length: 0\r\n\r\n",
				);
			} else {
				res("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
			}
		});
		const db = openDb(":memory:");
		scopeAll(db);

		const raw = Buffer.from(
			`GET /login HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`,
			"latin1",
		);
		await sendRaw({
			scheme: "http",
			db,
			raw,
			followRedirects: true,
			cookieJar: true,
		});
		expect(seens[1]).not.toContain("S=1");
		expect(seens[1]).not.toContain("Cookie:");
	});
});

describe("repeater + decoder over REST", () => {
	it("POST /v1/repeater/send happy path, 403 out-of-scope, 400 invalid", async () => {
		const port = await origin((_seen, res) => {
			res("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
		});
		const db = openDb(":memory:");
		scopeAll(db);
		const app = createApiTestApp({ db });
		cleanups.push(() => app.close());

		const ok = await app.inject({
			method: "POST",
			url: "/v1/repeater/send",
			payload: {
				raw_b64: Buffer.from(
					`GET /x HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`,
					"latin1",
				).toString("base64"),
				// Stage 0.2: the UI derives the scheme from the recorded flow and
				// sends it explicitly; a send without one is refused pre-socket
				scheme: "http",
			},
		});
		expect(ok.statusCode).toBe(200);
		const body = ok.json();
		expect(body.status).toBe(200);
		expect(Buffer.from(body.res_b64, "base64").toString("latin1")).toContain(
			"200 OK",
		);
		expect(listFlows(db, { source: "repeater" })).toHaveLength(1);

		// out of scope: nuke the include, add an exclude
		addScopeRule(db, { kind: "exclude", hostRegex: ".*" });
		const blocked = await app.inject({
			method: "POST",
			url: "/v1/repeater/send",
			payload: {
				raw_b64: Buffer.from(
					`GET /x HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`,
					"latin1",
				).toString("base64"),
				scheme: "http",
			},
		});
		expect(blocked.statusCode).toBe(403);
		expect(blocked.json().error).toBe("out-of-scope");

		const invalid = await app.inject({
			method: "POST",
			url: "/v1/repeater/send",
			payload: {
				raw_b64: Buffer.from(
					"GET /x HTTP/1.1 no blank line",
					"latin1",
				).toString("base64"),
			},
		});
		expect(invalid.statusCode).toBe(400);
		expect(invalid.json().error).toBe("invalid-request");
	});

	it("POST /v1/decode transforms and reports failures as 422", async () => {
		const db = openDb(":memory:");
		const app = createApiTestApp({ db });
		cleanups.push(() => app.close());

		const out = await app.inject({
			method: "POST",
			url: "/v1/decode",
			payload: {
				op: "base64",
				direction: "decode",
				input_b64: Buffer.from("aGVsbG8=", "utf8").toString("base64"),
			},
		});
		expect(out.statusCode).toBe(200);
		expect(Buffer.from(out.json().output_b64, "base64").toString("utf8")).toBe(
			"hello",
		);

		const bad = await app.inject({
			method: "POST",
			url: "/v1/decode",
			payload: {
				op: "gzip",
				direction: "decode",
				input_b64: Buffer.from("plain text", "utf8").toString("base64"),
			},
		});
		expect(bad.statusCode).toBe(422);
		expect(bad.json().error).toBe("decode-failed");
	});
});

/**
 * HTTPS origin with its own CA + leaf (independent from the proxy CA) that
 * answers every request with a scripted response.
 * @param {string} host
 * @param {(seen: string) => string} respond - returns the raw response bytes
 * @returns {Promise<number>} port
 */
async function tlsOrigin(host, respond) {
	const caDir = mkdtempSync(join(tmpdir(), "bc-rep-ca-"));
	tempDirs.push(caDir);
	const ca = await loadOrCreateCa(caDir);
	const leaf = await new LeafCertCache(ca).forHost(host);
	/** @type {Set<tls.TLSSocket>} */
	const sockets = new Set();
	const server = tls.createServer(
		{ key: leaf.key, cert: leaf.cert },
		(sock) => {
			sockets.add(sock);
			/** @type {Buffer[]} */
			const chunks = [];
			sock.on("data", (/** @type {Buffer} */ d) => {
				chunks.push(d);
				const seen = Buffer.concat(chunks).toString("latin1");
				if (seen.includes("\r\n\r\n")) {
					sock.write(Buffer.from(respond(seen), "latin1"));
				}
			});
		},
	);
	await new Promise((resolve) =>
		server.listen(0, "127.0.0.1", () => resolve(undefined)),
	);
	cleanups.push(async () => {
		for (const s of sockets) s.destroy();
		await new Promise((resolve) => server.close(() => resolve(undefined)));
	});
	return /** @type {import("node:net").AddressInfo} */ (server.address()).port;
}

describe("scheme and port hints (Send to Repeater on a captured flow)", () => {
	it("sends a captured https flow as https when the caller says so", {
		timeout: 20000,
	}, async () => {
		// an https flow is captured origin-form with a bare Host header —
		// without the hint the sender would infer plaintext http:80
		const port = await tlsOrigin(
			"127.0.0.1",
			() => "HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\nOKAY",
		);
		const db = openDb(":memory:");
		scopeAll(db);

		const raw = Buffer.from(
			"GET /login.jsp HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
			"latin1",
		);
		const result = await sendRaw({ db, raw, scheme: "https", port });
		expect(result.status).toBe(200);

		const flows = listFlows(db, { source: "repeater" });
		expect(flows).toHaveLength(1);
		expect(flows[0]?.scheme).toBe("https");
		expect(flows[0]?.port).toBe(port);
	});

	it("lets an explicit port in the request win over the port hint", {
		timeout: 20000,
	}, async () => {
		let originSawAnything = false;
		const port = await origin((_seen, res) => {
			originSawAnything = true;
			res("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
		});
		const db = openDb(":memory:");
		scopeAll(db);

		// Host states the origin's real port — the hint (a different port)
		// must not override the bytes the user sent
		const raw = Buffer.from(
			`GET /x HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`,
			"latin1",
		);
		const result = await sendRaw({ db, raw, scheme: "http", port: 59999 });
		expect(result.status).toBe(200);
		expect(originSawAnything).toBe(true);

		const flows = listFlows(db, { source: "repeater" });
		expect(flows[0]?.port).toBe(port);
	});

	it("applies the hint to the first hop only, redirects route themselves", {
		timeout: 20000,
	}, async () => {
		let plainSeen = false;
		const plainPort = await origin((_seen, res) => {
			plainSeen = true;
			res("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
		});
		const tlsPort = await tlsOrigin("127.0.0.1", (seen) =>
			seen.includes("GET /first")
				? `HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:${plainPort}/second\r\nContent-Length: 0\r\n\r\n`
				: "HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n",
		);
		const db = openDb(":memory:");
		scopeAll(db);

		const raw = Buffer.from(
			"GET /first HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
			"latin1",
		);
		const result = await sendRaw({
			db,
			raw,
			scheme: "https",
			port: tlsPort,
			followRedirects: true,
		});
		expect(result.status).toBe(200);
		expect(plainSeen).toBe(true);

		const flows = listFlows(db, { source: "repeater" });
		expect(flows).toHaveLength(2);
		const [second, first] = [flows[0], flows[1]];
		// hop 1: https with the hint; hop 2: plaintext http from Location,
		// NOT the https hint
		expect(first?.scheme).toBe("https");
		expect(second?.scheme).toBe("http");
		expect(second?.port).toBe(plainPort);
	});
});
