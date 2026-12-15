import { afterEach, describe, expect, it } from "vitest";
import { generateApiAuth } from "../engine/api/auth.js";
import { createApiApp } from "../engine/api/rest.js";
import { openDb } from "../engine/store/repo.js";
import {
	closeTestWebSocket,
	rawHttpRequest,
	webSocketUpgrade,
} from "./helpers/api.js";

/** @type {Array<() => Promise<void>>} */
const cleanups = [];

afterEach(async () => {
	for (const cleanup of cleanups.reverse()) await cleanup();
	cleanups.length = 0;
});

/** @param {{ socket: import("node:net").Socket }} upgraded */
async function closeUpgrade(upgraded) {
	if (upgraded.socket.destroyed) return;
	closeTestWebSocket(upgraded.socket);
}

async function listen() {
	const db = openDb(":memory:");
	const auth = generateApiAuth();
	const app = createApiApp({ db, auth });
	await app.listen({ port: 0, host: "127.0.0.1" });
	const address = app.server.address();
	const port =
		typeof address === "object" && address !== null ? address.port : 0;
	cleanups.push(async () => {
		await app.close();
		db.close();
	});
	return { app, auth, port };
}

describe("local API authentication", () => {
	it("requires explicit per-run credentials", () => {
		const db = openDb(":memory:");
		expect(() =>
			createApiApp({
				db,
				// @ts-expect-error production callers cannot disable authentication
				auth: undefined,
			}),
		).toThrow(/requires per-run auth/);
		db.close();
		const first = generateApiAuth();
		const second = generateApiAuth();
		expect(first.credential).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(first.bootstrapSecret).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(first.credential).not.toBe(second.credential);
		expect(first.credential).not.toBe(first.bootstrapSecret);
	});

	it("returns a generic 401 for missing and incorrect credentials", async () => {
		const { app } = await listen();
		const missing = await app.inject({ method: "GET", url: "/v1/flows" });
		const wrong = await app.inject({
			method: "GET",
			url: "/v1/flows",
			headers: { authorization: "Bearer wrong" },
		});
		expect(missing.statusCode).toBe(401);
		expect(wrong.statusCode).toBe(401);
		expect(missing.json()).toEqual(wrong.json());
		expect(missing.json()).toEqual({ error: "unauthorized" });
	});

	it("bootstraps a host-only cookie once and accepts it on /v1", async () => {
		const { app, auth } = await listen();
		const session = await app.inject({
			method: "POST",
			url: "/v1/session",
			headers: {
				authorization: `Bearer ${auth.bootstrapSecret}`,
				origin: "http://localhost",
			},
		});
		expect(session.statusCode).toBe(204);
		const setCookie = session.headers["set-cookie"];
		expect(typeof setCookie).toBe("string");
		const cookie = /** @type {string} */ (setCookie);
		expect(cookie).toContain(`bc_api=${auth.credential}`);
		expect(cookie).toContain("HttpOnly");
		expect(cookie).toContain("SameSite=Strict");
		expect(cookie).toContain("Path=/v1");
		expect(cookie).not.toContain("Domain=");
		const value = cookie.split(";")[0] ?? "";
		const listed = await app.inject({
			method: "GET",
			url: "/v1/flows",
			headers: { cookie: value },
		});
		expect(listed.statusCode).toBe(200);
		const replay = await app.inject({
			method: "POST",
			url: "/v1/session",
			headers: {
				authorization: `Bearer ${auth.bootstrapSecret}`,
				origin: "http://localhost",
			},
		});
		expect(replay.statusCode).toBe(401);
	});

	it("requires Origin for cookie mutations but not non-browser bearer calls", async () => {
		const { app, auth } = await listen();
		const cookie = `bc_api=${auth.credential}`;
		const payload = { kind: "include", host_regex: "^lab\\.test$" };
		const noOrigin = await app.inject({
			method: "POST",
			url: "/v1/scope",
			headers: { cookie },
			payload,
		});
		expect(noOrigin.statusCode).toBe(403);
		expect(noOrigin.json()).toEqual({ error: "forbidden" });
		const crossOrigin = await app.inject({
			method: "POST",
			url: "/v1/scope",
			headers: { cookie, origin: "https://attacker.test" },
			payload,
		});
		expect(crossOrigin.statusCode).toBe(403);
		const browser = await app.inject({
			method: "POST",
			url: "/v1/scope",
			headers: { cookie, origin: "http://localhost" },
			payload,
		});
		expect(browser.statusCode).toBe(201);
		const bearer = await app.inject({
			method: "POST",
			url: "/v1/scope",
			headers: { authorization: `Bearer ${auth.credential}` },
			payload,
		});
		expect(bearer.statusCode).toBe(201);
	});

	it("validates real socket Host and Origin before using credentials", async () => {
		const { auth, port } = await listen();
		const authorization = `Bearer ${auth.credential}`;
		const badHost = await rawHttpRequest(port, {
			headers: { host: "attacker.test", authorization },
		});
		expect(badHost.status).toBe(403);
		const loopback = await rawHttpRequest(port, {
			headers: { host: `localhost:${port}`, authorization },
		});
		expect(loopback.status).toBe(200);
		const badOrigin = await rawHttpRequest(port, {
			headers: { authorization, origin: "http://attacker.test" },
		});
		expect(badOrigin.status).toBe(403);
		const mismatchedOrigin = await rawHttpRequest(port, {
			method: "POST",
			path: "/v1/scope",
			headers: {
				cookie: `bc_api=${auth.credential}`,
				origin: `http://localhost:${port}`,
				"content-type": "application/json",
			},
			body: JSON.stringify({ kind: "include", host_regex: "^lab\\.test$" }),
		});
		expect(mismatchedOrigin.status).toBe(403);
		const validOrigin = await rawHttpRequest(port, {
			method: "POST",
			path: "/v1/scope",
			headers: {
				cookie: `bc_api=${auth.credential}`,
				origin: `http://127.0.0.1:${port}`,
				"content-type": "application/json",
			},
			body: JSON.stringify({ kind: "include", host_regex: "^lab\\.test$" }),
		});
		expect(validOrigin.status).toBe(201);
	});

	it("authenticates WebSocket upgrades and enforces browser Origin", async () => {
		const { auth, port } = await listen();
		const missing = await webSocketUpgrade(port);
		expect(missing.status).toBe(401);
		await closeUpgrade(missing);

		const bearer = await webSocketUpgrade(port, {
			authorization: `Bearer ${auth.credential}`,
		});
		expect(bearer.status).toBe(101);
		await closeUpgrade(bearer);

		const cookieWithoutOrigin = await webSocketUpgrade(port, {
			cookie: `bc_api=${auth.credential}`,
		});
		expect(cookieWithoutOrigin.status).toBe(403);
		await closeUpgrade(cookieWithoutOrigin);

		const badOrigin = await webSocketUpgrade(port, {
			authorization: `Bearer ${auth.credential}`,
			origin: "http://attacker.test",
		});
		expect(badOrigin.status).toBe(403);
		await closeUpgrade(badOrigin);

		const cookie = await webSocketUpgrade(port, {
			cookie: `bc_api=${auth.credential}`,
			origin: `http://127.0.0.1:${port}`,
		});
		expect(cookie.status).toBe(101);
		await closeUpgrade(cookie);
	});

	it("allows the extension origin only with its bearer credential", async () => {
		const { app, auth } = await listen();
		const origin = "chrome-extension://abcdefghijklmnopqrstuvwxyzabcdef";
		const bearer = await app.inject({
			method: "POST",
			url: "/v1/browser/send-to-repeater",
			headers: {
				authorization: `Bearer ${auth.credential}`,
				origin,
			},
			payload: { url: "http://lab.test/" },
		});
		expect(bearer.statusCode).toBe(404); // auth passed; no such flow
		const cookie = await app.inject({
			method: "POST",
			url: "/v1/browser/send-to-repeater",
			headers: { cookie: `bc_api=${auth.credential}`, origin },
			payload: { url: "http://lab.test/" },
		});
		expect(cookie.statusCode).toBe(403);
	});
});
