// Kill switch tests (Phase 3 Stage 1.4).
//
// The gate: freeze levels stop in-flight work and the agent cannot lift a
// freeze. Every level's scope, the cut list, the bounded wait, the proxy /
// OAST / Intruder / Macro coverage, the persistence across a restart (a
// restart must NOT silently lift an operator freeze), and the structural
// "no MCP tool touches the control surface" guarantee.
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { generateApiAuth } from "../engine/api/auth.js";
import { createApiApp } from "../engine/api/rest.js";
import {
	AUTOMATION_SOURCES,
	cutInflight,
	freezeEngine,
	getFreeze,
	listInflight,
	sendFrozen,
	thawEngine,
} from "../engine/pipeline/kill.js";
import { FrozenError, sendRaw } from "../engine/pipeline/sender.js";
import { startProxyListener } from "../engine/proxy/listener.js";
import {
	createMacro,
	listAuditEntries,
	listFlows,
	openDb,
} from "../engine/store/repo.js";
import { IntruderManager } from "../engine/tools/intruder/manager.js";
import { MacroManager } from "../engine/tools/macro/manager.js";
import { OastManager } from "../engine/tools/oast/manager.js";
import { startOastServer } from "../engine/tools/oast/server.js";
import { EXPECTED_TOOLS } from "./mcp-expected-tools.js";

/** @type {Array<() => Promise<void>>} */
const cleanups = [];
afterEach(async () => {
	for (const c of cleanups.reverse()) await c();
	cleanups.length = 0;
});

/**
 * @param {(sock: net.Socket) => void} onConnection
 * @returns {Promise<number>} the port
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
	const address = /** @type {import("node:net").AddressInfo} */ (
		server.address()
	);
	cleanups.push(async () => {
		for (const s of sockets) s.destroy();
		await new Promise((resolve) => {
			server.close(() => resolve(undefined));
		});
	});
	return address.port;
}

/**
 * An origin that answers after `delayMs` — the in-flight send has a window
 * to be cut.
 * @param {number} delayMs
 */
async function slowOrigin(delayMs = 400) {
	let hits = 0;
	const server = http.createServer((_req, res) => {
		hits += 1;
		setTimeout(() => {
			res.writeHead(200, { "content-type": "text/plain" });
			res.end("slow-response");
		}, delayMs);
	});
	await new Promise((resolve) =>
		server.listen(0, "127.0.0.1", () => resolve(undefined)),
	);
	cleanups.push(
		() =>
			new Promise((resolve) => {
				server.closeAllConnections?.();
				server.close(() => resolve(undefined));
			}),
	);
	return {
		port: /** @type {import("node:net").AddressInfo} */ (server.address()).port,
		hits: () => hits,
	};
}

/** An origin that accepts and NEVER answers — pending I/O the abort must
 * not wait on. */
async function silentOrigin() {
	return listenServer(() => {
		// accept and hold: the send sits in readResponse
	});
}

/** @param {import("better-sqlite3").Database} db */
function seedScope(db) {
	db.prepare(
		`INSERT INTO scope_rule (kind, host_regex, path_regex, enabled, note)
		 VALUES ('include', '127\\.0\\.0\\.1', NULL, 1, 'test lab')`,
	).run();
}

/**
 * @param {() => boolean} check
 * @param {number} [ms]
 */
async function waitFor(check, ms = 4000) {
	const start = Date.now();
	while (!check()) {
		if (Date.now() - start > ms) throw new Error("waitFor timeout");
		await new Promise((r) => setTimeout(r, 10));
	}
}

describe("freeze state", () => {
	it("persists across a reopen — a restart must not lift a freeze", () => {
		const dir = mkdtempSync(join(tmpdir(), "bc-kill-"));
		cleanups.push(async () => {
			rmSync(dir, { recursive: true, force: true });
		});
		const dbPath = join(dir, "project.sqlite");
		const db = openDb(dbPath);
		freezeEngine(db, { level: "global", by: "operator-test" });
		db.close();
		// the engine comes back: the freeze is still there (fail-safe)
		const reopened = openDb(dbPath);
		cleanups.push(async () => {
			reopened.close();
		});
		expect(getFreeze(reopened)).toMatchObject({
			level: "global",
			frozenBy: "operator-test",
		});
		expect(thawEngine(reopened)).toBe(true);
		expect(getFreeze(reopened)).toBeNull();
		expect(thawEngine(reopened)).toBe(false);
	});

	it("sendFrozen scopes the levels", () => {
		expect(sendFrozen(null, "agent")).toBe(false);
		const network = {
			level: /** @type {"network"} */ ("network"),
			frozenAtMs: 0,
			frozenBy: "x",
		};
		for (const source of AUTOMATION_SOURCES) {
			expect(sendFrozen(network, source), source).toBe(true);
		}
		expect(sendFrozen(network, "repeater")).toBe(false);
		expect(sendFrozen(network, "proxy")).toBe(false);
		const global = {
			level: /** @type {"global"} */ ("global"),
			frozenAtMs: 0,
			frozenBy: "x",
		};
		for (const source of ["agent", "repeater", "proxy", "macro"]) {
			expect(sendFrozen(global, source), source).toBe(true);
		}
	});
});

describe("sender enforcement", () => {
	it("network freeze refuses agent sends pre-socket, audited, no flow", async () => {
		const db = openDb(":memory:");
		seedScope(db);
		cleanups.push(async () => {
			db.close();
		});
		const lab = await slowOrigin(50);
		const raw = Buffer.from(
			`GET / HTTP/1.1\r\nHost: 127.0.0.1:${lab.port}\r\nConnection: close\r\n\r\n`,
			"latin1",
		);
		freezeEngine(db, { level: "network" });
		await expect(
			sendRaw({
				db,
				blobStore: null,
				raw,
				source: "agent",
				scheme: "http",
				port: lab.port,
			}),
		).rejects.toThrow(FrozenError);
		expect(listFlows(db)).toHaveLength(0);
		expect(lab.hits()).toBe(0);
		expect(
			listAuditEntries(db).some((e) => e.action === "send-blocked-frozen"),
		).toBe(true);
		// thawing is the operator's way back
		thawEngine(db);
		const sent = await sendRaw({
			db,
			blobStore: null,
			raw,
			source: "agent",
			scheme: "http",
			port: lab.port,
		});
		expect(sent.status).toBe(200);
	});

	it("network freeze leaves manual sends alone; global freeze does not", async () => {
		const db = openDb(":memory:");
		seedScope(db);
		cleanups.push(async () => {
			db.close();
		});
		const lab = await slowOrigin(10);
		const raw = Buffer.from(
			`GET / HTTP/1.1\r\nHost: 127.0.0.1:${lab.port}\r\nConnection: close\r\n\r\n`,
			"latin1",
		);
		freezeEngine(db, { level: "network" });
		const manual = await sendRaw({
			db,
			blobStore: null,
			raw,
			source: "repeater",
			scheme: "http",
			port: lab.port,
		});
		expect(manual.status).toBe(200);
		freezeEngine(db, { level: "global" });
		await expect(
			sendRaw({
				db,
				blobStore: null,
				raw,
				source: "repeater",
				scheme: "http",
				port: lab.port,
			}),
		).rejects.toThrow(FrozenError);
	});

	it("an in-flight send ends aborted when the freeze cuts it", async () => {
		const db = openDb(":memory:");
		seedScope(db);
		cleanups.push(async () => {
			db.close();
		});
		const lab = await slowOrigin(2000);
		const raw = Buffer.from(
			`GET /cut HTTP/1.1\r\nHost: 127.0.0.1:${lab.port}\r\nConnection: close\r\n\r\n`,
			"latin1",
		);
		// the rejection handler rides with the promise: a freeze can abort it
		// before the assertion below runs (an unattached rejection would
		// surface as an unhandled error)
		const sending = sendRaw({
			db,
			blobStore: null,
			raw,
			source: "agent",
			scheme: "http",
			port: lab.port,
		}).then(
			(result) => ({ result, error: null }),
			(error) => ({ result: null, error }),
		);
		await waitFor(() => lab.hits() === 1);
		freezeEngine(db, { level: "global" });
		const cut = await cutInflight({ waitMs: 2000 });
		const settled = await sending;
		expect(settled.error).toBeInstanceOf(Error);
		expect(cut.cut).toHaveLength(1);
		expect(cut.cut[0].label).toContain("GET 127.0.0.1");
		expect(cut.forced).toHaveLength(0);
		// the flow is honest: aborted, reason `frozen`-cut, not an error
		await waitFor(() => listFlows(db).some((f) => f.state === "aborted"));
		const flow = listFlows(db)[0];
		expect(flow.state).toBe("aborted");
	});

	it("the bounded wait does not hang on pending I/O", async () => {
		const db = openDb(":memory:");
		seedScope(db);
		cleanups.push(async () => {
			db.close();
		});
		const silent = await silentOrigin();
		const raw = Buffer.from(
			`GET /hang HTTP/1.1\r\nHost: 127.0.0.1:${silent}\r\nConnection: close\r\n\r\n`,
			"latin1",
		);
		const sending = sendRaw({
			db,
			blobStore: null,
			raw,
			source: "agent",
			scheme: "http",
			port: silent,
			timeoutMs: 30_000,
		}).catch((err) => err);
		await waitFor(() => {
			// the socket is connected and waiting for a response that never comes
			return listInflight().length > 0;
		});
		freezeEngine(db, { level: "global" });
		const started = Date.now();
		const cut = await cutInflight({ waitMs: 500 });
		const elapsed = Date.now() - started;
		// waitMs=500 + polling slack — never the send's 30 s timeout
		expect(elapsed).toBeLessThan(2500);
		expect(cut.forced).toHaveLength(0);
		await sending;
	});
});

describe("REST control surface", () => {
	async function engineApp() {
		const db = openDb(":memory:");
		seedScope(db);
		const auth = generateApiAuth();
		const app = createApiApp({ db, auth, blobStore: null });
		await app.listen({ port: 0, host: "127.0.0.1" });
		const address = /** @type {{ port: number }} */ (app.server.address());
		cleanups.push(async () => {
			await app.close();
			db.close();
		});
		return { db, auth, url: `http://127.0.0.1:${address.port}` };
	}

	it("freeze/thaw/status require the operator credential", async () => {
		const engine = await engineApp();
		const unauthenticated = await fetch(`${engine.url}/v1/control/freeze`);
		expect(unauthenticated.status).toBe(401);
		const post = await fetch(`${engine.url}/v1/control/freeze`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ level: "global" }),
		});
		expect(post.status).toBe(401);
	});

	it("freezes, reports the cut list, and thaws — audited", async () => {
		const engine = await engineApp();
		/** @param {RequestInit & { body?: string }} [init] */
		const control = (init = {}) =>
			fetch(`${engine.url}/v1/control/freeze`, {
				...init,
				headers: {
					authorization: `Bearer ${engine.auth.credential}`,
					// Fastify rejects an empty body with a JSON content type —
					// the header rides only with a body
					...(init.body === undefined
						? {}
						: { "content-type": "application/json" }),
					...init.headers,
				},
			});
		const bad = await control({
			method: "POST",
			body: JSON.stringify({ level: "sideways" }),
		});
		expect(bad.status).toBe(400);

		const frozen = await control({
			method: "POST",
			body: JSON.stringify({ level: "network" }),
		});
		expect(frozen.status).toBe(200);
		const frozenBody =
			/** @type {{ freeze: { level: string }, cut: unknown } } */ (
				await frozen.json()
			);
		expect(frozenBody.freeze.level).toBe("network");
		expect(frozenBody.cut).toBeDefined();

		const status = await control();
		const statusBody =
			/** @type {{ freeze: { level: string } | null, inflight: unknown[] }} */ (
				await status.json()
			);
		expect(statusBody.freeze?.level).toBe("network");
		expect(statusBody.inflight).toEqual([]);

		const thawed = await control({ method: "DELETE" });
		expect(
			/** @type {{ freeze: null }} */ (await thawed.json()).freeze,
		).toBeNull();

		const actions = listAuditEntries(engine.db).map((e) => e.action);
		expect(actions).toContain("control-freeze");
		expect(actions).toContain("control-thaw");
	});

	it("a frozen send is refused 423 through the repeater route", async () => {
		const engine = await engineApp();
		const lab = await slowOrigin(10);
		await fetch(`${engine.url}/v1/control/freeze`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${engine.auth.credential}`,
				"content-type": "application/json",
			},
			body: JSON.stringify({ level: "global" }),
		});
		const raw = Buffer.from(
			`GET / HTTP/1.1\r\nHost: 127.0.0.1:${lab.port}\r\nConnection: close\r\n\r\n`,
			"latin1",
		);
		const res = await fetch(`${engine.url}/v1/repeater/send`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${engine.auth.credential}`,
				"content-type": "application/json",
			},
			body: JSON.stringify({
				raw_b64: raw.toString("base64"),
				scheme: "http",
				port: lab.port,
			}),
		});
		expect(res.status).toBe(423);
		expect(await res.json()).toMatchObject({
			error: "frozen",
			level: "global",
		});
		expect(lab.hits()).toBe(0);
	});
});

describe("no MCP surface can lift a freeze", () => {
	it("the tool list has no control tool", () => {
		const controlLike = EXPECTED_TOOLS.filter((name) =>
			/control|freeze|thaw|kill/i.test(name),
		);
		expect(controlLike).toEqual([]);
	});
});

describe("proxy under freeze", () => {
	/**
	 * @param {number} proxyPort
	 * @param {number} originPort
	 */
	async function proxyRequest(proxyPort, originPort, path = "/x") {
		const client = net.connect(proxyPort, "127.0.0.1");
		cleanups.push(
			() =>
				new Promise((resolve) => {
					client.destroy();
					resolve(undefined);
				}),
		);
		/** @type {Buffer[]} */
		const parts = [];
		client.on("data", (d) => parts.push(/** @type {Buffer} */ (d)));
		client.write(
			Buffer.from(
				`GET http://127.0.0.1:${originPort}${path} HTTP/1.1\r\nHost: 127.0.0.1:${originPort}\r\nConnection: close\r\n\r\n`,
				"latin1",
			),
		);
		return {
			response: async () => {
				await waitFor(() => parts.length > 0);
				return Buffer.concat(parts).toString("latin1");
			},
			// the cut can destroy the socket before this is asked — `destroyed`
			// is the durable truth, the close event only a transition
			gone: async () => {
				if (client.destroyed) return true;
				await new Promise((resolve) => {
					client.once("close", () => resolve(undefined));
					setTimeout(resolve, 1500);
				});
				return client.destroyed;
			},
		};
	}

	it("global freeze cuts in-flight exchanges and refuses new ones", async () => {
		const db = openDb(":memory:");
		cleanups.push(async () => {
			db.close();
		});
		const lab = await slowOrigin(3000);
		const proxy = await startProxyListener({ port: 0, db });
		cleanups.push(proxy.close);

		const inflight = await proxyRequest(proxy.port, lab.port, "/cut");
		await waitFor(() => lab.hits() === 1);
		freezeEngine(db, { level: "global" });
		const cut = await cutInflight({ waitMs: 2000 });
		// the cut exchange ends `aborted` with the honest reason `frozen`
		await waitFor(() => listFlows(db).some((f) => f.state === "aborted"));
		const flow = listFlows(db)[0];
		expect(flow.state).toBe("aborted");
		expect(flow.error).toBe("frozen");
		expect(cut.cut.some((entry) => entry.label.includes("GET"))).toBe(true);
		// the client sees the connection drop, not a response
		expect(await inflight.gone()).toBe(true);

		// a new request during the freeze: synthetic 503, conn event, no flow
		const refused = await proxyRequest(proxy.port, lab.port, "/new");
		expect(await refused.response()).toContain("503");
		// the conn event rides the batch writer — wait for it to land
		await waitFor(() => {
			const events = /** @type {Array<{ kind: string }>} */ (
				db.prepare("SELECT kind FROM conn_event").all()
			);
			return events.some((e) => e.kind === "frozen");
		});
		expect(listFlows(db)).toHaveLength(1);

		// thawing is the operator's way back
		thawEngine(db);
		const after = await proxyRequest(proxy.port, lab.port, "/after");
		expect(await after.response()).toContain("200");
	});

	it("network freeze leaves manual browsing alone", async () => {
		const db = openDb(":memory:");
		cleanups.push(async () => {
			db.close();
		});
		const lab = await slowOrigin(10);
		const proxy = await startProxyListener({ port: 0, db });
		cleanups.push(proxy.close);
		freezeEngine(db, { level: "network" });
		const req = await proxyRequest(proxy.port, lab.port);
		expect(await req.response()).toContain("200");
		// the flow lands through the batch writer — wait for it
		await waitFor(() => listFlows(db).length === 1);
		expect(listFlows(db)[0].source).toBe("proxy");
	});
});

describe("OAST under a global freeze", () => {
	it("records the callback but does not answer", async () => {
		const db = openDb(":memory:");
		cleanups.push(async () => {
			db.close();
		});
		const oast = new OastManager({ db, port: 0 });
		const handle = await startOastServer({ manager: oast });
		cleanups.push(handle.close);
		freezeEngine(db, { level: "global" });
		// the callback lands: recorded as evidence, but the socket ends with
		// no answer (the engine sends nothing while frozen)
		const callback = net.connect(handle.port, "127.0.0.1");
		cleanups.push(
			() =>
				new Promise((resolve) => {
					callback.destroy();
					resolve(undefined);
				}),
		);
		callback.write("GET /tok-xyz HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
		await waitFor(() => {
			const rows = /** @type {unknown[]} */ (
				db.prepare("SELECT * FROM oast_interaction").all()
			);
			return rows.length === 1;
		});
		const answered = await new Promise((resolve) => {
			callback.once("data", () => resolve(true));
			callback.once("close", () => resolve(false));
			setTimeout(() => resolve(false), 1000);
		});
		expect(answered).toBe(false);
	});
});

describe("Intruder and Macro under freeze", () => {
	it("a freeze stops a running Intruder job (cancelled, audited, nothing more sent)", async () => {
		const db = openDb(":memory:");
		seedScope(db);
		cleanups.push(async () => {
			db.close();
		});
		const lab = await slowOrigin(1500);
		const intruder = new IntruderManager({
			db,
			blobStore: null,
			payloadDir: "data/payloads",
		});
		const jobId = intruder.start({
			raw: Buffer.from(
				`GET /§item§ HTTP/1.1\r\nHost: 127.0.0.1:${lab.port}\r\nConnection: close\r\n\r\n`,
				"latin1",
			),
			mode: "sniper",
			payload_sets: [{ type: "manual", values: ["a", "b", "c"] }],
			processors: {},
			config: { scheme: "http", port: lab.port, baseline: false },
			match_pattern: "",
		});
		await waitFor(() => lab.hits() === 1);
		freezeEngine(db, { level: "network" });
		await cutInflight({ waitMs: 2000 });
		await waitFor(() => {
			const row = /** @type {{ state: string } | undefined} */ (
				db.prepare("SELECT state FROM intruder_job WHERE id = ?").get(jobId)
			);
			return row !== undefined && row.state !== "running";
		});
		const row = /** @type {{ state: string } | undefined} */ (
			db.prepare("SELECT state FROM intruder_job WHERE id = ?").get(jobId)
		);
		expect(row?.state).toBe("cancelled");
		expect(lab.hits()).toBe(1);
		expect(
			listAuditEntries(db).some((e) => e.action === "intruder-frozen-stopped"),
		).toBe(true);
	});

	it("network freeze refuses a macro run", async () => {
		const db = openDb(":memory:");
		seedScope(db);
		cleanups.push(async () => {
			db.close();
		});
		const macros = new MacroManager({ db, blobStore: null });
		const macroId = createMacro(db, {
			name: "frozen-login",
			requestB64: Buffer.from(
				"POST /login HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
				"latin1",
			).toString("base64"),
			extractions: [],
		});
		freezeEngine(db, { level: "network" });
		await expect(macros.run(macroId, { scheme: "http" })).rejects.toThrow(
			FrozenError,
		);
	});
});
