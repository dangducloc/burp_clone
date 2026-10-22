import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseRequest, parseResponse } from "../engine/http/parser.js";
import { importHar } from "../engine/import/har.js";
import { listFlows, openDb, searchFlows } from "../engine/store/repo.js";

const FIXTURE = readFileSync(
	join(import.meta.dirname, "har", "juice-shop-sample.har"),
	"utf8",
);

describe("HAR import (fixture end-to-end)", () => {
	it("imports http entries, skips data: URLs, marks fidelity reconstructed", () => {
		const db = openDb(":memory:");
		const result = importHar(db, null, FIXTURE);
		expect(result).toEqual({ imported: 4, skipped: 1 });

		const flows = listFlows(db, { source: "import" });
		expect(flows).toHaveLength(4);
		for (const flow of flows) {
			expect(flow.fidelity).toBe("reconstructed");
			expect(flow.state).toBe("complete");
			expect(flow.in_scope).toBe(0);
		}
		const byTarget = new Map(flows.map((f) => [f.target, f]));
		const home = byTarget.get("/");
		expect(home?.scheme).toBe("https");
		expect(home?.host).toBe("localhost");
		expect(home?.port).toBe(8443);
		expect(home?.status).toBe(200);
		const login = byTarget.get("/rest/user/login");
		expect(login?.method).toBe("POST");
		expect(login?.status).toBe(401);
	});

	it("reconstructed heads parse with the engine parser", () => {
		const db = openDb(":memory:");
		importHar(db, null, FIXTURE);
		for (const flow of listFlows(db, { source: "import" })) {
			const req = parseRequest(flow.req_head, { defaultBody: "none" });
			expect(req.method).toBe(flow.method);
			const res = parseResponse(/** @type {Buffer} */ (flow.res_head));
			expect(res.statusCode).toBe(flow.status);
		}
	});

	it("passes exporter headers through and decodes base64 bodies", () => {
		const db = openDb(":memory:");
		importHar(db, null, FIXTURE);
		const flows = listFlows(db, { source: "import" });

		const login = /** @type {import("../engine/store/repo.js").FlowRow} */ (
			flows.find((f) => f.target === "/rest/user/login")
		);
		const head = login.req_head.toString("latin1");
		expect(head.startsWith("POST /rest/user/login HTTP/1.1\r\n")).toBe(true);
		expect(head).toContain("Host: localhost:8443\r\n");
		expect(head).toContain("Content-Length: 54\r\n");
		expect(
			Buffer.from(/** @type {Buffer} */ (login.req_body)).toString("utf8"),
		).toContain("wrongpass");

		const favicon = /** @type {import("../engine/store/repo.js").FlowRow} */ (
			flows.find((f) => f.target.includes("favicon"))
		);
		const png = Buffer.from("iVBORw0KGgo=", "base64");
		expect(
			Buffer.from(/** @type {Buffer} */ (favicon.res_body)).equals(png),
		).toBe(true);
		const res = parseResponse(/** @type {Buffer} */ (favicon.res_head));
		expect(res.statusCode).toBe(200);
	});

	it("recorded text is FTS-searchable for real questions", () => {
		const db = openDb(":memory:");
		importHar(db, null, FIXTURE);
		expect(searchFlows(db, "juice").length).toBeGreaterThan(0);
		expect(searchFlows(db, "Invalid").length).toBeGreaterThan(0);
		expect(searchFlows(db, "wrongpass").length).toBe(1);
		expect(searchFlows(db, "no-such-token-anywhere")).toHaveLength(0);
	});

	it("tolerates a BOM in front of the JSON", () => {
		const db = openDb(":memory:");
		const result = importHar(db, null, `\uFEFF${FIXTURE}`);
		expect(result.imported).toBe(4);
	});

	it("normalizes versions and tolerates broken timestamps", () => {
		const db = openDb(":memory:");
		importHar(db, null, FIXTURE);
		const quirky = listFlows(db, { source: "import" }).find((f) =>
			f.target.includes("Quanity"),
		);
		expect(quirky?.http_version).toBe("bogus-version");
		expect(quirky?.ts_ms).toBeGreaterThan(0);
	});
});
