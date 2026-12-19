import http from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runAuthzMatrix } from "../engine/authz/manager.js";
import { exportCaseMarkdown } from "../engine/cases/report.js";
import { createCase, getCase } from "../engine/cases/service.js";
import { sendRaw } from "../engine/pipeline/sender.js";
import { openDb } from "../engine/store/repo.js";

/** @type {http.Server | null} */
let origin = null;
/** @type {import("better-sqlite3").Database} */
let db = /** @type {any} */ (undefined);
let originPort = 0;

beforeEach(async () => {
	const server = http.createServer((req, res) => {
		const auth = req.headers.authorization ?? "";
		const body =
			auth === "Bearer admin" || auth === "Bearer user" ? "admin" : "denied";
		const status =
			auth === "Bearer admin" || auth === "Bearer user" ? 200 : 403;
		res.writeHead(status, {
			"content-type": "text/plain",
			"content-length": String(body.length),
		});
		res.end(body);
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

describe("authorization matrix", () => {
	it("replays anonymous and role requests and attaches only divergent evidence", async () => {
		const raw = Buffer.from(
			`GET /admin HTTP/1.1\r\nHost: 127.0.0.1:${originPort}\r\nAuthorization: Bearer admin\r\nConnection: close\r\n\r\n`,
			"latin1",
		);
		const baseline = await sendRaw({
			scheme: "http",
			db,
			blobStore: null,
			raw,
			source: "repeater",
			port: originPort,
		});
		const created = createCase(db, { title: "authz case" });
		const result = await runAuthzMatrix(db, null, {
			baselineFlowId: baseline.flowId,
			roles: [{ name: "user", headers: { Authorization: "Bearer user" } }],
			caseId: created.investigation.id,
		});
		expect(result.runs).toHaveLength(2);
		expect(result.runs[0]).toMatchObject({
			role: "anonymous",
			status: 403,
			divergent: true,
		});
		expect(result.runs[1]).toMatchObject({
			role: "user",
			status: 200,
			divergent: false,
		});
		const serialized = JSON.stringify(result);
		expect(serialized).not.toContain("Bearer");
		expect(serialized).not.toContain("admin");
		const evidence = getCase(db, created.investigation.id)?.evidence ?? [];
		expect(evidence).toHaveLength(1);
		expect(evidence[0]).toMatchObject({
			role: "proof",
			note: "authz-matrix:anonymous",
		});
	});

	it("keeps credential values out of exported case evidence", async () => {
		const raw = Buffer.from(
			`GET /admin HTTP/1.1\r\nHost: 127.0.0.1:${originPort}\r\nAuthorization: Bearer admin\r\nConnection: close\r\n\r\n`,
			"latin1",
		);
		const baseline = await sendRaw({
			scheme: "http",
			db,
			blobStore: null,
			raw,
			source: "repeater",
			port: originPort,
		});
		const created = createCase(db, { title: "redaction case" });
		const result = await runAuthzMatrix(db, null, {
			baselineFlowId: baseline.flowId,
			roles: [{ name: "operator", headers: { Authorization: "Bearer admin" } }],
			caseId: created.investigation.id,
		});
		const divergent = result.runs.filter((run) => run.divergent);
		expect(divergent).toHaveLength(1);
		expect(divergent[0]?.role).toBe("anonymous");
		const bundle = getCase(db, created.investigation.id);
		if (bundle === undefined) throw new Error("case missing");
		const markdown = exportCaseMarkdown(db, null, bundle);
		expect(markdown).not.toContain("Bearer");
		expect(markdown).toContain("authz-matrix:anonymous");
	});
});
