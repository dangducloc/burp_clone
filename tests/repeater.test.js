import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createApiApp } from "../engine/api/rest.js";
import { OutOfScopeError, sendRaw } from "../engine/pipeline/sender.js";
import {
	addScopeRule,
	listAuditEntries,
	listFlows,
	openDb,
} from "../engine/store/repo.js";

/** @type {Array<() => Promise<void>>} */
const cleanups = [];
afterEach(async () => {
	for (const c of cleanups.reverse()) await c();
	cleanups.length = 0;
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
		const result = await sendRaw({ db, raw });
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
		await expect(sendRaw({ db, raw })).rejects.toThrow(OutOfScopeError);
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
		await expect(sendRaw({ db, raw })).rejects.toThrow(OutOfScopeError);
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
		const result = await sendRaw({ db, raw });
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
		const result = await sendRaw({ db, raw, followRedirects: true });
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
		await expect(sendRaw({ db, raw, followRedirects: true })).rejects.toThrow(
			OutOfScopeError,
		);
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
		const result = await sendRaw({ db, raw });
		expect(result.status).toBe(302);
		expect(result.hops).toHaveLength(1);
	});
});

describe("repeater + decoder over REST", () => {
	it("POST /v1/repeater/send happy path, 403 out-of-scope, 400 invalid", async () => {
		const port = await origin((_seen, res) => {
			res("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
		});
		const db = openDb(":memory:");
		scopeAll(db);
		const app = createApiApp({ db });
		cleanups.push(() => app.close());

		const ok = await app.inject({
			method: "POST",
			url: "/v1/repeater/send",
			payload: {
				raw_b64: Buffer.from(
					`GET /x HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`,
					"latin1",
				).toString("base64"),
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
		const app = createApiApp({ db });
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
