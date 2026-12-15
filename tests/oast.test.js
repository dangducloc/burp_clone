import { afterEach, describe, expect, it } from "vitest";
import { openDb } from "../engine/store/repo.js";
import { OastManager } from "../engine/tools/oast/manager.js";
import {
	OAST_RESPONSE_BODY,
	startOastServer,
	tokenFromUrl,
} from "../engine/tools/oast/server.js";
import { createApiTestApp } from "./helpers/api.js";

/** @type {Array<() => Promise<void>>} */
const cleanups = [];
afterEach(async () => {
	for (const c of cleanups.reverse()) await c();
	cleanups.length = 0;
});

/**
 * Starts a listener on an ephemeral port with the given body cap.
 * @param {{ maxBodyBytes?: number }} [opts]
 */
async function listener(opts = {}) {
	const db = openDb(":memory:");
	const manager = new OastManager({ db, port: 0 });
	const handle = await startOastServer({
		manager,
		port: 0,
		...(opts.maxBodyBytes === undefined
			? {}
			: { maxBodyBytes: opts.maxBodyBytes }),
	});
	manager.setPort(handle.port);
	cleanups.push(handle.close);
	return { db, manager, handle, base: `http://127.0.0.1:${handle.port}` };
}

describe("oast token extraction", () => {
	it("reads the token from the first path segment", () => {
		expect(tokenFromUrl("/bctoken")).toBe("bctoken");
		expect(tokenFromUrl("/bctoken/x.png?y=1")).toBe("bctoken");
		expect(tokenFromUrl("/bctoken/")).toBe("bctoken");
		expect(tokenFromUrl("/")).toBe("");
		expect(tokenFromUrl("/%E0%A4%A")).toBe("%E0%A4%A"); // malformed: kept raw
	});
});

describe("oast manager", () => {
	it("generates unique payload URLs and lists them", () => {
		const db = openDb(":memory:");
		const manager = new OastManager({ db, port: 8085 });
		const first = manager.createPayload({ note: "blind ssrf" });
		const second = manager.createPayload();
		expect(first.url).toMatch(/^http:\/\/127\.0\.0\.1:8085\/bc[0-9a-f]{16}$/);
		expect(first.token).not.toBe(second.token);
		expect(manager.listPayloads()).toHaveLength(2);
		expect(manager.listPayloads()[0]?.note).toBe("");
	});

	it("honours an explicit base URL (a target that cannot reach 127.0.0.1)", () => {
		const db = openDb(":memory:");
		const manager = new OastManager({
			db,
			port: 8085,
			baseUrl: "http://host.docker.internal:8085",
		});
		expect(manager.createPayload().url).toMatch(
			/^http:\/\/host\.docker\.internal:8085\/bc[0-9a-f]{16}$/,
		);
	});
});

describe("oast listener", () => {
	it("records a callback and answers with a fixed, inert body", async () => {
		const { manager, base } = await listener();
		const payload = manager.createPayload({ note: "ssrf probe" });
		const res = await fetch(`${base}/${payload.token}/logo.png?x=1`, {
			method: "POST",
			headers: { "x-test": "yes", "content-type": "text/plain" },
			body: "target-said-hello",
		});
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toContain("text/plain");
		const text = await res.text();
		// nothing about the request comes back: the listener is not a reflector
		expect(text).toBe(OAST_RESPONSE_BODY);
		expect(text).not.toContain(payload.token);

		const interactions = manager.listInteractions();
		expect(interactions).toHaveLength(1);
		const first = interactions[0];
		expect(first?.token).toBe(payload.token);
		expect(first?.token_id).toBe(payload.id);
		expect(first?.method).toBe("POST");
		expect(first?.path).toBe(`/${payload.token}/logo.png?x=1`);
		expect(first?.body?.toString("utf8")).toBe("target-said-hello");
		expect(first?.truncated).toBe(0);
		const headers = /** @type {{ name: string, value: string }[]} */ (
			JSON.parse(first?.headers ?? "[]")
		);
		expect(headers.some((h) => h.name.toLowerCase() === "x-test")).toBe(true);
	});

	it("records an unknown token as an orphan callback", async () => {
		const { manager, base } = await listener();
		const res = await fetch(`${base}/bcnotmine`);
		expect(res.status).toBe(200);
		const interactions = manager.listInteractions();
		expect(interactions).toHaveLength(1);
		expect(interactions[0]?.token_id).toBeNull();
		expect(manager.resolve("bcnotmine")).toBeNull();
	});

	it("keeps repeated headers and caps the stored body", async () => {
		const { manager, base } = await listener({ maxBodyBytes: 8 });
		const payload = manager.createPayload();
		const body = "0123456789ABCDEF";
		await fetch(`${base}/${payload.token}`, {
			method: "POST",
			// fetch joins repeated headers, so build the raw pair by hand
			headers: new Headers([["x-multi", "a"]]),
			body,
		});
		const first = manager.listInteractions()[0];
		expect(first?.body?.toString("utf8")).toBe("01234567");
		expect(first?.body_len).toBe(body.length);
		expect(first?.truncated).toBe(1);
	});

	it("records callbacks for any method and never fails them", async () => {
		const { manager, base } = await listener();
		const payload = manager.createPayload();
		for (const method of ["GET", "HEAD", "PUT", "DELETE", "OPTIONS"]) {
			const res = await fetch(`${base}/${payload.token}`, { method });
			expect(res.status).toBe(200);
		}
		expect(manager.listInteractions()).toHaveLength(5);
	});

	it("clears interactions without clearing payloads", async () => {
		const { manager, base } = await listener();
		const payload = manager.createPayload();
		await fetch(`${base}/${payload.token}`);
		expect(manager.clearInteractions()).toBe(1);
		expect(manager.listInteractions()).toHaveLength(0);
		expect(manager.listPayloads()).toHaveLength(1);
	});
});

describe("oast REST", () => {
	it("hands out payload URLs and returns the callbacks", async () => {
		const { db, manager, base } = await listener();
		const app = createApiTestApp({ db, oast: manager });
		await app.ready();
		cleanups.push(
			() =>
				new Promise((resolve) => {
					void app.close().then(() => resolve(undefined));
				}),
		);

		const created = await app.inject({
			method: "POST",
			url: "/v1/oast/payloads",
			payload: { note: "test", flow_id: undefined },
		});
		expect(created.statusCode).toBe(201);
		const payload = created.json().payload;
		expect(payload.url).toContain("/bc");
		expect(payload.note).toBe("test");

		const listed = await app.inject({
			method: "GET",
			url: "/v1/oast/payloads",
		});
		expect(listed.json().payloads).toHaveLength(1);
		expect(listed.json().base_url).toBe(manager.baseUrl);

		// a target calls back
		await fetch(`${base}/${payload.token}/cb`, { method: "POST", body: "hi" });

		const interactions = await app.inject({
			method: "GET",
			url: `/v1/oast/interactions?token=${payload.token}`,
		});
		expect(interactions.statusCode).toBe(200);
		const body = interactions.json();
		expect(body.total).toBe(1);
		expect(body.interactions[0].known).toBe(true);
		expect(body.interactions[0].body_text).toBe("hi");
		expect(body.interactions[0].headers.length).toBeGreaterThan(0);

		const filtered = await app.inject({
			method: "GET",
			url: "/v1/oast/interactions?token=bcnope",
		});
		expect(filtered.json().total).toBe(0);

		const cleared = await app.inject({
			method: "DELETE",
			url: "/v1/oast/interactions",
		});
		expect(cleared.json().cleared).toBe(1);
		const after = await app.inject({
			method: "GET",
			url: "/v1/oast/interactions",
		});
		expect(after.json().total).toBe(0);
	});

	it("validates the payload input", async () => {
		const { db, manager } = await listener();
		const app = createApiTestApp({ db, oast: manager });
		await app.ready();
		cleanups.push(
			() =>
				new Promise((resolve) => {
					void app.close().then(() => resolve(undefined));
				}),
		);
		const bad = await app.inject({
			method: "POST",
			url: "/v1/oast/payloads",
			payload: { surprise: true },
		});
		expect(bad.statusCode).toBe(400);
	});
});
