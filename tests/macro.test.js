import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { OutOfScopeError } from "../engine/pipeline/sender.js";
import {
	addScopeRule,
	listAuditEntries,
	listFlows,
	openDb,
} from "../engine/store/repo.js";
import {
	extractTokens,
	findPlaceholders,
	substituteTokens,
} from "../engine/tools/macro/extract.js";
import { MacroManager } from "../engine/tools/macro/manager.js";
import { createApiTestApp } from "./helpers/api.js";

/** @type {Array<() => Promise<void>>} */
const cleanups = [];
afterEach(async () => {
	for (const c of cleanups.reverse()) await c();
	cleanups.length = 0;
});

/**
 * Origin that waits for the whole request (head + body) before answering.
 * @param {(seen: string, res: (response: string) => void) => void} handler
 * @returns {Promise<number>} port
 */
async function origin(handler) {
	const server = net.createServer((sock) => {
		/** @type {Buffer[]} */
		const chunks = [];
		sock.on("data", (d) => {
			chunks.push(/** @type {Buffer} */ (d));
			const seen = Buffer.concat(chunks).toString("latin1");
			const headEnd = seen.indexOf("\r\n\r\n");
			if (headEnd === -1) return;
			const cl = /content-length:\s*(\d+)/i.exec(seen.slice(0, headEnd));
			const need = headEnd + 4 + (cl === null ? 0 : Number(cl[1]));
			if (seen.length < need) return;
			handler(seen, (response) => {
				sock.write(Buffer.from(response, "latin1"));
			});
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

/** The login page the origin serves: a per-response CSRF token. */
const CSRF_PAGE = '<input name="csrf" value="tok123">';

/** @param {string} body */
function page(body) {
	return `HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: ${body.length}\r\n\r\n${body}`;
}

/** @param {import("better-sqlite3").Database} db */
function scopeAll(db) {
	addScopeRule(db, { kind: "include", hostRegex: ".*" });
}

describe("macro extraction and substitution (M10)", () => {
	it("captures the first capture group from a response", () => {
		const res = Buffer.from(
			'HTTP/1.1 200 OK\r\nContent-Type: text/html\r\n\r\n<input name="csrf" value="tok123">',
			"latin1",
		);
		const { tokens, missing } = extractTokens(
			[{ name: "csrf", pattern: 'name="csrf" value="([^"]+)"' }],
			res,
		);
		expect(tokens.csrf).toBe("tok123");
		expect(missing).toEqual([]);
	});

	it("uses the whole match when the pattern has no capture group", () => {
		const res = Buffer.from("HTTP/1.1 200 OK\r\n\r\nsession=abc", "latin1");
		const { tokens } = extractTokens(
			[{ name: "session", pattern: "session=[a-z]+" }],
			res,
		);
		expect(tokens.session).toBe("session=abc");
	});

	it("reports a rule that does not match as missing", () => {
		const res = Buffer.from("HTTP/1.1 200 OK\r\n\r\nnothing here", "latin1");
		const { tokens, missing } = extractTokens(
			[{ name: "csrf", pattern: 'value="([^"]+)"' }],
			res,
		);
		expect(tokens.csrf).toBeUndefined();
		expect(missing).toEqual(["csrf"]);
	});

	it("substitutes a placeholder and re-frames Content-Length", () => {
		const raw = Buffer.from(
			"POST /submit HTTP/1.1\r\nHost: lab\r\nContent-Length: 12\r\n\r\ncsrf={{csrf}}",
			"latin1",
		);
		const {
			raw: out,
			missing,
			used,
		} = substituteTokens(raw, { csrf: "tok123" });
		expect(missing).toEqual([]);
		expect(used).toEqual(["csrf"]);
		const text = out.toString("latin1");
		expect(text).toContain("csrf=tok123");
		expect(text).not.toContain("{{csrf}}");
		// the body is now 10 bytes long — the stale length would hang the server
		expect(text).toContain("Content-Length: 11");
	});

	it("leaves an unresolved placeholder alone and reports it", () => {
		const raw = Buffer.from(
			"GET /x HTTP/1.1\r\nHost: lab\r\n\r\ntoken={{csrf}}",
			"latin1",
		);
		const { raw: out, missing } = substituteTokens(raw, {});
		expect(missing).toEqual(["csrf"]);
		expect(out.toString("latin1")).toContain("{{csrf}}");
	});

	it("finds the placeholders of a request", () => {
		const raw = Buffer.from(
			"GET /x HTTP/1.1\r\nHost: lab\r\nCookie: a={{one}}; b={{two}}; c={{one}}\r\n\r\n",
			"latin1",
		);
		expect(findPlaceholders(raw)).toEqual(["one", "two"]);
	});
});

describe("macro manager (M10)", () => {
	it("runs a macro through the shared sender and captures the token", async () => {
		const port = await origin((_seen, res) => {
			res(page(CSRF_PAGE));
		});
		const db = openDb(":memory:");
		scopeAll(db);
		const macros = new MacroManager({ db });

		const id = macros.create({
			name: "login page",
			raw: Buffer.from(
				`GET /login HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`,
				"latin1",
			),
			extractions: [{ name: "csrf", pattern: 'name="csrf" value="([^"]+)"' }],
		});

		const run = await macros.run(id, { scheme: "http" });
		expect(run.status).toBe(200);
		expect(run.tokens.csrf).toBe("tok123");
		expect(run.missing).toEqual([]);

		// the macro run is a flow of its own
		const flows = listFlows(db, { source: "macro" });
		expect(flows).toHaveLength(1);
		expect(flows[0]?.target).toBe("/login");
		expect(flows[0]?.status).toBe(200);

		// the token map is persisted
		const stored = macros.get(id);
		expect(stored?.tokens).toContain('"csrf":"tok123"');
		expect(stored?.last_status).toBe(200);

		// the audit trail records the token NAME, never the value
		const audit = listAuditEntries(db, 10);
		const macroAudit = audit.find((a) => a.action === "macro-run");
		expect(macroAudit).toBeDefined();
		expect(macroAudit?.params).toContain("csrf");
		expect(macroAudit?.params).not.toContain("tok123");
	});

	it("refuses to run a macro whose target is out of scope", async () => {
		const port = await origin(() => {});
		const db = openDb(":memory:"); // no scope rule -> everything blocked
		const macros = new MacroManager({ db });
		const id = macros.create({
			name: "blocked",
			raw: Buffer.from(
				`GET /login HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`,
				"latin1",
			),
			extractions: [{ name: "csrf", pattern: "([a-z]+)" }],
		});
		await expect(macros.run(id, { scheme: "http" })).rejects.toThrow(
			OutOfScopeError,
		);
		expect(listFlows(db)).toHaveLength(0);
		expect(macros.get(id)?.last_error).toContain("out-of-scope");
	});

	it("substitutes the captured token into another request", async () => {
		const port = await origin((seen, res) => {
			if (seen.includes("GET /login")) {
				res(page(CSRF_PAGE));
			} else {
				res("HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\ndone");
			}
		});
		const db = openDb(":memory:");
		scopeAll(db);
		const macros = new MacroManager({ db });
		const id = macros.create({
			name: "login page",
			raw: Buffer.from(
				`GET /login HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`,
				"latin1",
			),
			extractions: [{ name: "csrf", pattern: 'name="csrf" value="([^"]+)"' }],
		});

		const resolved = await macros.resolve({
			raw: Buffer.from(
				`POST /submit HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Length: 12\r\n\r\ncsrf={{csrf}}`,
				"latin1",
			),
			macroIds: [id],
			scheme: "http",
		});
		expect(resolved.missing).toEqual([]);
		expect(resolved.tokens.csrf).toBe("tok123");
		expect(resolved.raw.toString("latin1")).toContain("csrf=tok123");
		expect(resolved.raw.toString("latin1")).toContain("Content-Length: 11");
		expect(resolved.runs).toHaveLength(1);
	});

	it("rejects an invalid extraction rule", async () => {
		const db = openDb(":memory:");
		const macros = new MacroManager({ db });
		expect(() =>
			macros.create({
				name: "bad",
				raw: Buffer.from("GET / HTTP/1.1\r\nHost: lab\r\n\r\n", "latin1"),
				extractions: [{ name: "x y", pattern: "([a-z]+)" }],
			}),
		).toThrow(/token name/);
		expect(() =>
			macros.create({
				name: "bad",
				raw: Buffer.from("GET / HTTP/1.1\r\nHost: lab\r\n\r\n", "latin1"),
				extractions: [{ name: "x", pattern: "([a-z]+" }],
			}),
		).toThrow(/RE2/);
	});
});

describe("macros over REST (M10)", () => {
	it("creates, runs and resolves a macro", async () => {
		const port = await origin((seen, res) => {
			if (seen.includes("GET /login")) {
				res(page(CSRF_PAGE));
			} else {
				res("HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\ndone");
			}
		});
		const db = openDb(":memory:");
		scopeAll(db);
		const app = createApiTestApp({ db });
		cleanups.push(() => app.close());

		const created = await app.inject({
			method: "POST",
			url: "/v1/macros",
			payload: {
				name: "login page",
				raw_b64: Buffer.from(
					`GET /login HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`,
					"latin1",
				).toString("base64"),
				extractions: [{ name: "csrf", pattern: 'name="csrf" value="([^"]+)"' }],
			},
		});
		expect(created.statusCode).toBe(201);
		const macroId = created.json().macro.id;
		expect(created.json().macro.extractions[0].name).toBe("csrf");

		const list = await app.inject({ method: "GET", url: "/v1/macros" });
		expect(list.json().macros).toHaveLength(1);

		const ran = await app.inject({
			method: "POST",
			url: `/v1/macros/${macroId}/run`,
			payload: { scheme: "http" },
		});
		expect(ran.statusCode).toBe(200);
		expect(ran.json().tokens.csrf).toBe("tok123");
		expect(ran.json().status).toBe(200);

		const resolved = await app.inject({
			method: "POST",
			url: "/v1/macros/resolve",
			payload: {
				raw_b64: Buffer.from(
					`POST /submit HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Length: 12\r\n\r\ncsrf={{csrf}}`,
					"latin1",
				).toString("base64"),
				macro_ids: [macroId],
				scheme: "http",
			},
		});
		expect(resolved.statusCode).toBe(200);
		expect(resolved.json().missing).toEqual([]);
		expect(
			Buffer.from(resolved.json().raw_b64, "base64").toString("latin1"),
		).toContain("csrf=tok123");
	});

	it("sends a repeater request with the macro token substituted", async () => {
		/** @type {string | undefined} */
		let seen;
		const port = await origin((request, res) => {
			if (request.includes("GET /login")) {
				res(page(CSRF_PAGE));
			} else {
				seen = request;
				res("HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\ndone");
			}
		});
		const db = openDb(":memory:");
		scopeAll(db);
		const app = createApiTestApp({ db });
		cleanups.push(() => app.close());

		const created = await app.inject({
			method: "POST",
			url: "/v1/macros",
			payload: {
				name: "login page",
				raw_b64: Buffer.from(
					`GET /login HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`,
					"latin1",
				).toString("base64"),
				extractions: [{ name: "csrf", pattern: 'name="csrf" value="([^"]+)"' }],
			},
		});
		const macroId = created.json().macro.id;

		const sent = await app.inject({
			method: "POST",
			url: "/v1/repeater/send",
			payload: {
				raw_b64: Buffer.from(
					`POST /submit HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Length: 12\r\n\r\ncsrf={{csrf}}`,
					"latin1",
				).toString("base64"),
				macro_ids: [macroId],
				scheme: "http",
			},
		});
		expect(sent.statusCode).toBe(200);
		expect(sent.json().status).toBe(200);
		expect(seen).toContain("csrf=tok123");
		expect(seen).not.toContain("{{csrf}}");
		expect(Buffer.from(sent.json().req_b64, "base64").toString("latin1")).toBe(
			seen,
		);
		// One Repeater Send resolves the macro once and sends the final
		// request once. The UI must use req_b64 instead of resolving again.
		expect(listFlows(db, { source: "macro" })).toHaveLength(1);
		expect(listFlows(db, { source: "repeater" })).toHaveLength(1);
	});

	it("refuses to send a request whose macro did not produce the token", async () => {
		const port = await origin((_seen, res) => {
			res("HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nplain");
		});
		const db = openDb(":memory:");
		scopeAll(db);
		const app = createApiTestApp({ db });
		cleanups.push(() => app.close());

		// the macro runs fine, but its extraction does not match
		const created = await app.inject({
			method: "POST",
			url: "/v1/macros",
			payload: {
				name: "no token here",
				raw_b64: Buffer.from(
					`GET /login HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`,
					"latin1",
				).toString("base64"),
				extractions: [{ name: "csrf", pattern: 'value="([^"]+)"' }],
			},
		});
		const macroId = created.json().macro.id;

		const sent = await app.inject({
			method: "POST",
			url: "/v1/repeater/send",
			payload: {
				raw_b64: Buffer.from(
					`POST /submit HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Length: 12\r\n\r\ncsrf={{csrf}}`,
					"latin1",
				).toString("base64"),
				macro_ids: [macroId],
				scheme: "http",
			},
		});
		expect(sent.statusCode).toBe(422);
		expect(sent.json().error).toBe("missing-tokens");
		expect(sent.json().missing).toEqual(["csrf"]);
		// nothing was sent — the placeholder would have gone out literally
		expect(listFlows(db, { source: "repeater" })).toHaveLength(0);
	});
});
