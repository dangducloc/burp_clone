import { afterEach, describe, expect, it, vi } from "vitest";
import { createApiApp } from "../engine/api/rest.js";
import { HookRegistry, isValidHookUrl } from "../engine/pipeline/hooks.js";
import { bus } from "../engine/store/bus.js";

describe("hook registry", () => {
	it("validates webhook urls", () => {
		expect(isValidHookUrl("http://localhost:9099/x")).toBe(true);
		expect(isValidHookUrl("https://collector.example/hook")).toBe(true);
		expect(isValidHookUrl("file:///etc/passwd")).toBe(false);
		expect(isValidHookUrl("not a url")).toBe(false);
	});

	it("add/update/remove/list round-trip", () => {
		const hooks = new HookRegistry();
		const hook = hooks.add({
			name: "watch",
			event: "on_request",
			url: "http://localhost:9099/hook",
		});
		expect(hook.enabled).toBe(true);
		expect(hooks.list()).toHaveLength(1);
		expect(hooks.update(hook.id, { enabled: false })?.enabled).toBe(false);
		expect(hooks.update(999, { enabled: false })).toBeUndefined();
		expect(hooks.remove(hook.id)).toBe(true);
		expect(hooks.list()).toHaveLength(0);
	});

	it("dispatch emits a bus hook event with capped heads", () => {
		const hooks = new HookRegistry();
		hooks.add({
			name: "watch",
			event: "on_request",
			url: "http://localhost:9/hook",
			maxBytes: 16,
		});
		const seen = /** @type {unknown[]} */ ([]);
		bus.on("hook", (p) => seen.push(p));
		hooks.dispatch(
			"on_request",
			{
				flowId: 1,
				scheme: "http",
				host: "lab",
				port: 80,
				method: "GET",
				target: "/",
				reqHead: Buffer.alloc(64, 0x41),
			},
			undefined,
		);
		bus.removeAllListeners("hook");
		expect(seen).toHaveLength(1);
		const event = /** @type {Record<string, unknown>} */ (seen[0]);
		expect(event.event).toBe("on_request");
		expect(event.host).toBe("lab");
		// 16 capped bytes = 22 b64 chars (with padding)
		expect(String(event.req_head_b64)).toHaveLength(24);
		// no hook bound to on_response → no webhook hit attempted for it
	});

	it("dispatch skips disabled hooks", () => {
		const hooks = new HookRegistry();
		const hook = hooks.add({
			name: "off",
			event: "on_response",
			url: "http://localhost:9/hook",
		});
		hooks.update(hook.id, { enabled: false });
		const seen = /** @type {unknown[]} */ ([]);
		bus.on("hook", (p) => seen.push(p));
		hooks.dispatch(
			"on_response",
			{
				flowId: 1,
				scheme: "http",
				host: "lab",
				port: 80,
				method: "GET",
				target: "/",
				reqHead: Buffer.alloc(0),
				resHead: Buffer.alloc(0),
			},
			undefined,
		);
		bus.removeAllListeners("hook");
		expect(seen).toHaveLength(0);
	});

	it("webhook failure is reported via connEvent, not thrown", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(() => Promise.reject(new Error("ECONNREFUSED"))),
		);
		const hooks = new HookRegistry();
		hooks.add({
			name: "dead",
			event: "on_request",
			url: "http://localhost:9/hook",
			timeoutMs: 100,
		});
		const connEvents = /** @type {Array<[string, string]>} */ ([]);
		hooks.dispatch(
			"on_request",
			{
				flowId: 2,
				scheme: "http",
				host: "lab",
				port: 80,
				method: "POST",
				target: "/x",
				reqHead: Buffer.alloc(0),
			},
			(kind, detail) => connEvents.push([kind, detail]),
		);
		await vi.waitFor(() => {
			expect(connEvents).toHaveLength(1);
			expect(connEvents[0][0]).toBe("hook_error");
		});
		vi.unstubAllGlobals();
	});
});

describe("REST /v1/hooks", () => {
	it("CRUD round-trip with validation", async () => {
		const db = /** @type {any} */ (
			await import("../engine/store/repo.js")
		).openDb(":memory:");
		const app = createApiApp({ db });
		const created = await app.inject({
			method: "POST",
			url: "/v1/hooks",
			payload: {
				name: "watch",
				event: "on_request",
				url: "http://localhost:9099/hook",
				include_body: true,
			},
		});
		expect(created.statusCode).toBe(201);
		const { id } = created.json();

		const bad = await app.inject({
			method: "POST",
			url: "/v1/hooks",
			payload: { name: "x", event: "on_request", url: "ftp://nope" },
		});
		expect(bad.statusCode).toBe(400);

		const patched = await app.inject({
			method: "PATCH",
			url: `/v1/hooks/${id}`,
			payload: { enabled: false },
		});
		expect(patched.json().enabled).toBe(false);

		const list = await app.inject({ method: "GET", url: "/v1/hooks" });
		expect(list.json().hooks).toHaveLength(1);

		const del = await app.inject({ method: "DELETE", url: `/v1/hooks/${id}` });
		expect(del.json().ok).toBe(true);
		const gone = await app.inject({
			method: "DELETE",
			url: `/v1/hooks/${id}`,
		});
		expect(gone.statusCode).toBe(404);
	});
});

afterEach(() => {
	bus.removeAllListeners("hook");
});
