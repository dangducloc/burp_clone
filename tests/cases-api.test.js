import http from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sendRaw } from "../engine/pipeline/sender.js";
import { openDb } from "../engine/store/repo.js";
import { createApiTestApp } from "./helpers/api.js";

/** @type {http.Server | null} */
let origin = null;
/** @type {import("better-sqlite3").Database} */
let db = /** @type {any} */ (undefined);
let originPort = 0;

beforeEach(async () => {
	const server = http.createServer((_req, res) => {
		res.sendDate = false; // identical retests must not differ at a second boundary
		res.writeHead(200, { "content-type": "text/plain", "content-length": 10 });
		res.end("vulnerable");
	});
	origin = server;
	await new Promise((resolve) =>
		server.listen(0, "127.0.0.1", () => resolve(undefined)),
	);
	originPort = /** @type {import("node:net").AddressInfo} */ (server.address())
		.port;
	db = openDb(":memory:");
	db.prepare(
		"INSERT INTO scope_rule (kind, host_regex, enabled) VALUES ('include', '^127\\.0\\.0\\.1$', 1)",
	).run();
});

afterEach(async () => {
	db?.close();
	if (origin !== null) {
		origin.closeAllConnections?.();
		await new Promise((resolve) => origin?.close(resolve));
	}
	origin = null;
	db = /** @type {any} */ (undefined);
});

describe("Case Files REST", () => {
	it("creates, inspects, updates, retests, and exports a case", async () => {
		const app = createApiTestApp({ db, blobStore: null });
		const base = await sendRaw({
			scheme: "http",
			db,
			blobStore: null,
			raw: Buffer.from(
				`GET /case HTTP/1.1\r\nHost: 127.0.0.1:${originPort}\r\nConnection: close\r\n\r\n`,
				"latin1",
			),
			source: "repeater",
			port: originPort,
		});
		const create = await app.inject({
			method: "POST",
			url: "/v1/cases",
			payload: {
				title: "API case",
				summary: "REST proof",
				severity: "high",
				baseline_flow_id: base.flowId,
			},
		});
		expect(create.statusCode).toBe(201);
		const created = create.json();
		expect(created.investigation).toMatchObject({
			title: "API case",
			status: "draft",
		});
		expect(
			created.evidence.map((/** @type {{ role: string }} */ link) => link.role),
		).toEqual(["baseline"]);

		const list = await (
			await app.inject({ method: "GET", url: "/v1/cases" })
		).json();
		expect(list.cases).toHaveLength(1);

		const confirmed = await app.inject({
			method: "PATCH",
			url: `/v1/cases/${created.investigation.id}`,
			payload: { status: "confirmed" },
		});
		expect(confirmed.json().investigation.status).toBe("confirmed");

		const retest = await app.inject({
			method: "POST",
			url: `/v1/cases/${created.investigation.id}/retest`,
			payload: {
				baseline_flow_id: base.flowId,
				raw_b64: Buffer.from(
					`GET /case HTTP/1.1\r\nHost: 127.0.0.1:${originPort}\r\nConnection: close\r\n\r\n`,
					"latin1",
				).toString("base64"),
				port: originPort,
				verdict: "vulnerable",
			},
		});
		expect(retest.statusCode).toBe(200);
		expect(retest.json().case.investigation.status).toBe("retested");
		expect(retest.json().comparison.equal).toBe(true);

		const detail = await app.inject({
			method: "GET",
			url: `/v1/cases/${created.investigation.id}`,
		});
		expect(
			detail
				.json()
				.evidence.map((/** @type {{ role: string }} */ link) => link.role),
		).toEqual(["baseline", "retest"]);

		const exported = await app.inject({
			method: "GET",
			url: `/v1/cases/${created.investigation.id}/export`,
		});
		expect(exported.statusCode).toBe(200);
		expect(exported.headers["content-type"]).toContain("text/markdown");
		expect(exported.body).toContain("equal=true");
		expect(exported.body).not.toContain("topsecret");
	});

	it("rejects unknown evidence and missing cases without losing state", async () => {
		const app = createApiTestApp({ db, blobStore: null });
		const created = await app.inject({
			method: "POST",
			url: "/v1/cases",
			payload: { title: "Validation case" },
		});
		const caseId = created.json().investigation.id;
		const evidence = await app.inject({
			method: "POST",
			url: `/v1/cases/${caseId}/evidence`,
			payload: { kind: "flow", evidence_id: 999999, role: "proof" },
		});
		expect(evidence.statusCode).toBe(400);
		expect(evidence.json().message).toContain("evidence not found");
		expect(
			(await app.inject({ method: "GET", url: `/v1/cases/${caseId}` })).json()
				.evidence,
		).toHaveLength(0);
		expect(
			(await app.inject({ method: "GET", url: "/v1/cases/999999" })).statusCode,
		).toBe(404);
	});
});
