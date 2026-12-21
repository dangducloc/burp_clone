import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseResponse } from "../engine/http/parser.js";
import { importHar } from "../engine/import/har.js";
import { addWsMessage, openDb } from "../engine/store/repo.js";
import { createApiTestApp } from "./helpers/api.js";

const FIXTURE = readFileSync(
	join(import.meta.dirname, "har", "juice-shop-sample.har"),
	"utf8",
);

/**
 * @returns {{ a: ReturnType<typeof createApiTestApp>, db: import("better-sqlite3").Database }}
 */
function app() {
	const db = openDb(":memory:");
	return { a: createApiTestApp({ db }), db };
}

/** @param {import("better-sqlite3").Database} db @returns {number} */
function seedFlows(db) {
	const summary = importHar(db, null, FIXTURE);
	return summary.imported;
}

describe("REST /v1/flows", () => {
	it("lists flows with pagination metadata and no wire bytes", async () => {
		const { a, db } = app();
		seedFlows(db);
		const res = await a.inject({
			method: "GET",
			url: "/v1/flows?limit=2&offset=1",
		});
		expect(res.statusCode).toBe(200);
		const body = res.json();
		expect(body.flows).toHaveLength(2);
		expect(body.total).toBe(4);
		const first = body.flows[0];
		expect(first.req_head).toBeUndefined();
		expect(first.res_body).toBeUndefined();
		expect(first).toHaveProperty("req_body_len");
	});

	it("returns the WebSocket messages of an upgraded flow", async () => {
		const { a, db } = app();
		seedFlows(db);
		const flowId = /** @type {number} */ (
			/** @type {{ id: number }} */ (
				db.prepare("SELECT id FROM flow ORDER BY id LIMIT 1").get()
			).id
		);
		addWsMessage(db, {
			flowId,
			direction: "client_to_server",
			opcode: 1,
			payload: Buffer.from("hello", "utf8"),
			size: 5,
		});
		addWsMessage(db, {
			flowId,
			direction: "server_to_client",
			opcode: 2,
			payload: Buffer.from([0xff, 0xfe]),
			size: 2,
			note: "truncated at 1 bytes",
		});

		const detail = (
			await a.inject({ method: "GET", url: `/v1/flows/${flowId}` })
		).json();
		expect(detail.ws_count).toBe(2);

		const res = await a.inject({
			method: "GET",
			url: `/v1/flows/${flowId}/ws`,
		});
		expect(res.statusCode).toBe(200);
		const body = res.json();
		expect(body.total).toBe(2);
		expect(body.messages[0]).toMatchObject({
			direction: "client_to_server",
			opcode_name: "text",
			size: 5,
			text: "hello",
			note: null,
		});
		// a binary frame keeps its bytes and never gets a text view
		expect(body.messages[1]).toMatchObject({
			opcode_name: "binary",
			text: null,
			note: "truncated at 1 bytes",
		});
		expect(
			Buffer.from(body.messages[1].payload_b64, "base64").equals(
				Buffer.from([0xff, 0xfe]),
			),
		).toBe(true);
	});

	it("filters by source, host and in_scope", async () => {
		const { a, db } = app();
		seedFlows(db);
		const bySource = await (
			await a.inject({ method: "GET", url: "/v1/flows?source=import" })
		).json();
		expect(bySource.total).toBe(4);
		const byHost = await (
			await a.inject({ method: "GET", url: "/v1/flows?host=localhost" })
		).json();
		expect(byHost.total).toBe(4);
		const byScope = await (
			await a.inject({ method: "GET", url: "/v1/flows?in_scope=1" })
		).json();
		expect(byScope.total).toBe(0);
		const bad = await a.inject({ method: "GET", url: "/v1/flows?source=nope" });
		expect(bad.statusCode).toBe(400);
	});

	it("full-text search finds login bodies", async () => {
		const { a, db } = app();
		seedFlows(db);
		const res = await a.inject({ method: "GET", url: "/v1/flows?q=wrongpass" });
		const body = res.json();
		expect(body.total).toBe(1);
		expect(body.flows[0].target).toBe("/rest/user/login");
	});

	it("returns one flow with base64 heads that parse via the engine", async () => {
		const { a, db } = app();
		seedFlows(db);
		const list = await (
			await a.inject({ method: "GET", url: "/v1/flows?limit=1" })
		).json();
		const id = list.flows[0].id;
		const res = await a.inject({ method: "GET", url: `/v1/flows/${id}` });
		const { flow } = res.json();
		expect(res.statusCode).toBe(200);
		const resHead = Buffer.from(flow.res_head_b64, "base64");
		expect(parseResponse(resHead).statusCode).toBe(flow.status);
		const missing = await a.inject({ method: "GET", url: "/v1/flows/999999" });
		expect(missing.statusCode).toBe(404);
		const bad = await a.inject({ method: "GET", url: "/v1/flows/zero" });
		expect(bad.statusCode).toBe(400);
	});

	it("serves raw bodies as octet-stream", async () => {
		const { a, db } = app();
		seedFlows(db);
		const list = await (
			await a.inject({ method: "GET", url: "/v1/flows" })
		).json();
		const login = /** @type {{ id: number }} */ (
			list.flows.find(
				(/** @type {{ target: string }} */ f) =>
					f.target === "/rest/user/login",
			)
		);
		const res = await a.inject({
			method: "GET",
			url: `/v1/flows/${login.id}/body?side=req`,
		});
		expect(res.statusCode).toBe(200);
		expect(res.headers["content-type"]).toContain("application/octet-stream");
		expect(res.body).toContain("wrongpass");
		const missing = await a.inject({
			method: "GET",
			url: `/v1/flows/999999/body?side=req`,
		});
		expect(missing.statusCode).toBe(404);
	});

	it("deletes flows in bulk and they disappear", async () => {
		const { a, db } = app();
		seedFlows(db);
		const list = await (
			await a.inject({ method: "GET", url: "/v1/flows" })
		).json();
		const ids = list.flows.map((/** @type {{ id: number }} */ f) => f.id);
		const del = await a.inject({
			method: "DELETE",
			url: "/v1/flows",
			payload: { ids: ids.slice(0, 2) },
		});
		expect(del.json()).toEqual({ deleted: 2, verdicts_invalidated: 0 });
		const after = await (
			await a.inject({ method: "GET", url: "/v1/flows" })
		).json();
		expect(after.total).toBe(2);
		const bad = await a.inject({
			method: "DELETE",
			url: "/v1/flows",
			payload: { ids: [] },
		});
		expect(bad.statusCode).toBe(400);
	});

	it("clears the whole history with all:true", async () => {
		const { a, db } = app();
		seedFlows(db);
		const clear = await a.inject({
			method: "DELETE",
			url: "/v1/flows",
			payload: { all: true },
		});
		expect(clear.json()).toEqual({ deleted: 4, verdicts_invalidated: 0 });
		const after = await (
			await a.inject({ method: "GET", url: "/v1/flows" })
		).json();
		expect(after.total).toBe(0);
		// clearing again is a no-op, and the FTS index is empty with it
		const again = await a.inject({
			method: "DELETE",
			url: "/v1/flows",
			payload: { all: true },
		});
		expect(again.json()).toEqual({ deleted: 0, verdicts_invalidated: 0 });
		const search = await (
			await a.inject({ method: "GET", url: "/v1/flows?q=wrongpass" })
		).json();
		expect(search.total).toBe(0);
		// the two shapes are exclusive
		const bad = await a.inject({
			method: "DELETE",
			url: "/v1/flows",
			payload: { all: true, ids: [1] },
		});
		expect(bad.statusCode).toBe(400);
	});

	it("patches annotations (tags, notes, in_scope) but never wire bytes", async () => {
		const { a, db } = app();
		seedFlows(db);
		const list = await (
			await a.inject({ method: "GET", url: "/v1/flows?limit=1" })
		).json();
		const id = list.flows[0].id;
		const res = await a.inject({
			method: "PATCH",
			url: `/v1/flows/${id}`,
			payload: { tags: ["recon"], notes: "interesting login" },
		});
		const { flow } = res.json();
		expect(JSON.parse(flow.tags)).toEqual(["recon"]);
		expect(flow.notes).toBe("interesting login");
		const bad = await a.inject({
			method: "PATCH",
			url: `/v1/flows/${id}`,
			payload: { status: 500 },
		});
		expect(bad.statusCode).toBe(400);
		const scoped = await a.inject({
			method: "PATCH",
			url: `/v1/flows/${id}`,
			payload: { in_scope: true },
		});
		expect(scoped.json().flow.in_scope).toBe(1);
		const inScopeList = await (
			await a.inject({ method: "GET", url: "/v1/flows?in_scope=1" })
		).json();
		expect(inScopeList.total).toBe(1);
	});
});

describe("REST /v1/scope", () => {
	it("creates, toggles, lists and deletes scope rules", async () => {
		const { a } = app();
		const created = await a.inject({
			method: "POST",
			url: "/v1/scope",
			payload: {
				kind: "include",
				host_regex: ".*\\.lab\\.local",
				note: "lab range",
			},
		});
		expect(created.statusCode).toBe(201);
		const { id } = created.json();

		const off = await a.inject({
			method: "PATCH",
			url: `/v1/scope/${id}`,
			payload: { enabled: false },
		});
		expect(off.json()).toEqual({ id, enabled: false });
		const list = await (
			await a.inject({ method: "GET", url: "/v1/scope" })
		).json();
		expect(list.rules[0].enabled).toBe(0);

		const del = await a.inject({ method: "DELETE", url: `/v1/scope/${id}` });
		expect(del.json()).toEqual({ deleted: 1, flows_deleted: 0 });
		const gone = await a.inject({ method: "DELETE", url: `/v1/scope/${id}` });
		expect(gone.statusCode).toBe(404);

		const bad = await a.inject({
			method: "POST",
			url: "/v1/scope",
			payload: { kind: "bogus", host_regex: "x" },
		});
		expect(bad.statusCode).toBe(400);
	});
});

describe("REST /v1/audit + /v1/conn-events", () => {
	it("exposes audit trail including imports", async () => {
		const { a, db } = app();
		seedFlows(db);
		const res = await a.inject({ method: "GET", url: "/v1/audit" });
		const { entries } = res.json();
		expect(
			entries.some(
				(/** @type {{ action: string }} */ e) => e.action === "import_har",
			),
		).toBe(true);
	});

	it("lists connection events (empty table is fine)", async () => {
		const { a } = app();
		const res = await a.inject({ method: "GET", url: "/v1/conn-events" });
		expect(res.json()).toEqual({ events: [] });
	});

	it("POST /v1/browser/open needs the browser hook", async () => {
		const { a } = app();
		const res = await a.inject({
			method: "POST",
			url: "/v1/browser/open",
			payload: {},
		});
		expect(res.statusCode).toBe(501);
		expect(res.json().error).toBe("browser-not-configured");
	});

	it("POST /v1/browser/open delegates to the hook and validates the url", async () => {
		const db = openDb(":memory:");
		/** @type {Array<string | undefined>} */
		const opened = [];
		const a = createApiTestApp({
			db,
			browser: {
				open: async (url) => {
					opened.push(url);
					return { pid: 42, profileDir: "tmp" };
				},
			},
		});
		const ok = await a.inject({
			method: "POST",
			url: "/v1/browser/open",
			payload: { url: "http://localhost:3000/" },
		});
		expect(ok.statusCode).toBe(200);
		expect(ok.json()).toEqual({ pid: 42, profileDir: "tmp" });
		expect(opened).toEqual(["http://localhost:3000/"]);
		const bad = await a.inject({
			method: "POST",
			url: "/v1/browser/open",
			payload: { url: "not a url at all with spaces in it maybe" },
		});
		expect(bad.statusCode).toBe(400);
	});
});
