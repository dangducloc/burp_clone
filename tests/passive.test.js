import { describe, expect, it } from "vitest";
import { parseResponse } from "../engine/http/parser.js";
import { storeBody } from "../engine/store/blobs.js";
import {
	createFlow,
	finishFlow,
	openDb,
	savePassiveFindings,
} from "../engine/store/repo.js";
import { runPassiveChecks } from "../engine/tools/passive/index.js";
import { createApiTestApp } from "./helpers/api.js";

/**
 * Builds a raw HTTP response wire buffer.
 * @param {Array<[string, string]>} headers
 * @param {string} [body]
 */
function resBytes(headers, body = "") {
	const head = [
		"HTTP/1.1 200 OK",
		...headers.map(([n, v]) => `${n}: ${v}`),
		"",
		"",
	].join("\r\n");
	return Buffer.concat([Buffer.from(head, "latin1"), Buffer.from(body)]);
}

describe("passive checks (pure)", () => {
	it("flags missing security headers on an HTML response", () => {
		const res = parseResponse(
			resBytes([
				["Content-Type", "text/html; charset=utf-8"],
				["Content-Length", "0"],
			]),
		);
		const findings = runPassiveChecks(res, "<p>hi</p>", { scheme: "https" });
		const ids = findings.map((f) => f.id);
		expect(ids).toContain("missing-content-security-policy");
		expect(ids).toContain("missing-strict-transport-security");
		expect(ids).toContain("missing-x-frame-options");
		expect(ids).not.toContain("cookie-missing-httponly");
	});

	it("does not demand HSTS on a plain-HTTP response", () => {
		const res = parseResponse(
			resBytes([
				["Content-Type", "text/html"],
				["Content-Length", "0"],
			]),
		);
		const ids = runPassiveChecks(res, "", { scheme: "http" }).map((f) => f.id);
		expect(ids).not.toContain("missing-strict-transport-security");
	});

	it("does not require HTML-only headers on non-HTML responses", () => {
		const res = parseResponse(
			resBytes([
				["Content-Type", "application/json"],
				["Content-Length", "2"],
			]),
		);
		const ids = runPassiveChecks(res, "{}").map((f) => f.id);
		expect(ids).not.toContain("missing-x-frame-options");
		expect(ids).not.toContain("missing-permissions-policy");
	});

	it("reports cookies without HttpOnly and Secure individually", () => {
		const res = parseResponse(
			resBytes([
				["Set-Cookie", "sid=abc; Path=/"],
				["Set-Cookie", "pref=x; HttpOnly; Path=/"],
			]),
		);
		const findings = runPassiveChecks(res, "", { scheme: "https" });
		const httponly = findings.filter((f) => f.id === "cookie-missing-httponly");
		const secure = findings.filter((f) => f.id === "cookie-missing-secure");
		expect(httponly).toHaveLength(1);
		expect(httponly[0].detail).toContain("sid");
		expect(secure).toHaveLength(2);
	});

	it("does not read a cookie value as an attribute", () => {
		const res = parseResponse(
			resBytes([["Set-Cookie", "token=httponly; Path=/"]]),
		);
		const ids = runPassiveChecks(res, "", { scheme: "https" }).map((f) => f.id);
		expect(ids).toContain("cookie-missing-httponly");
	});

	it("keeps findings of cookies with the same name apart", () => {
		const res = parseResponse(
			resBytes([
				["Set-Cookie", "sid=1; Path=/"],
				["Set-Cookie", "sid=2; Path=/"],
			]),
		);
		const findings = runPassiveChecks(res, "", { scheme: "https" });
		const httponly = findings.filter((f) => f.id === "cookie-missing-httponly");
		expect(httponly).toHaveLength(2);
		expect(httponly[0].detail).not.toBe(httponly[1].detail);
	});

	it("discloses server versions from headers and body", () => {
		const res = parseResponse(
			resBytes([
				["Content-Type", "text/html"],
				["Server", "Apache/2.4.49 (Unix)"],
				["X-Powered-By", "Express"],
			]),
		);
		const findings = runPassiveChecks(res, "powered by PHP/7.4.3 here");
		const header = findings.filter((f) => f.id === "version-disclosure-header");
		expect(header.some((f) => f.detail.includes("2.4.49"))).toBe(true);
		// no digits in "Express" — not a version leak
		expect(header.some((f) => f.detail.includes("Express"))).toBe(false);
		expect(
			findings.some(
				(f) => f.id === "version-disclosure-body" && f.detail.includes("7.4.3"),
			),
		).toBe(true);
	});
});

describe("REST /v1/passive", () => {
	/**
	 * @param {import("better-sqlite3").Database} db
	 * @returns {number}
	 */
	function seedVulnerableFlow(db) {
		const req = Buffer.from("GET / HTTP/1.1\r\nHost: lab\r\n\r\n", "latin1");
		const res = resBytes(
			[
				["Content-Type", "text/html"],
				["Set-Cookie", "sid=abc; Path=/"],
			],
			"<html></html>",
		);
		const flowId = createFlow(db, {
			source: "proxy",
			scheme: "http",
			host: "lab",
			port: 80,
			method: "GET",
			target: "/",
			reqHead: req,
		});
		finishFlow(db, flowId, {
			status: 200,
			resHead: res.subarray(0, res.indexOf("\r\n\r\n") + 4),
			resBody: storeBody(null, Buffer.from("<html></html>")),
		});
		return flowId;
	}

	it("scans flows, stores findings and lists them", async () => {
		const db = openDb(":memory:");
		const app = createApiTestApp({ db });
		const flowId = seedVulnerableFlow(db);

		const scan = await app.inject({
			method: "POST",
			url: "/v1/passive/scan",
			payload: { ids: [flowId] },
		});
		expect(scan.statusCode).toBe(200);
		const { scanned, results } = scan.json();
		expect(scanned).toBe(1);
		const ids = results[0].findings.map(
			(/** @type {{ id: string }} */ f) => f.id,
		);
		expect(ids).toContain("cookie-missing-httponly");
		expect(ids).toContain("missing-content-security-policy");

		const list = await app.inject({
			method: "GET",
			url: "/v1/passive/findings",
		});
		const { findings } = list.json();
		expect(findings.length).toBeGreaterThan(0);
		expect(findings[0]).toHaveProperty("host", "lab");

		// rescanning replaces, not duplicates
		await app.inject({
			method: "POST",
			url: "/v1/passive/scan",
			payload: { ids: [flowId] },
		});
		const again = await (
			await app.inject({ method: "GET", url: "/v1/passive/findings" })
		).json();
		expect(again.findings).toHaveLength(findings.length);

		// severity filter
		const high = await app.inject({
			method: "GET",
			url: "/v1/passive/findings?severity=high",
		});
		expect(high.json().findings).toHaveLength(0);
	});

	it("auto-scans the newest flows when no ids are given", async () => {
		const db = openDb(":memory:");
		const app = createApiTestApp({ db });
		seedVulnerableFlow(db);
		const scan = await app.inject({
			method: "POST",
			url: "/v1/passive/scan",
			payload: {},
		});
		expect(scan.json().scanned).toBe(1);
	});

	it("rejects invalid input", async () => {
		const db = openDb(":memory:");
		const app = createApiTestApp({ db });
		const bad = await app.inject({
			method: "POST",
			url: "/v1/passive/scan",
			payload: { ids: [-1] },
		});
		expect(bad.statusCode).toBe(400);
		const badSev = await app.inject({
			method: "GET",
			url: "/v1/passive/findings?severity=critical",
		});
		expect(badSev.statusCode).toBe(400);
	});

	it("savePassiveFindings is idempotent on direct repo use", () => {
		const db = openDb(":memory:");
		const flowId = seedVulnerableFlow(db);
		const findings =
			/** @type {import("../engine/store/repo.js").PassiveFindingInput[]} */ ([
				{
					id: "cookie-missing-secure",
					severity: "medium",
					title: "t",
					detail: "sid",
				},
				{
					id: "cookie-missing-secure",
					severity: "medium",
					title: "t",
					detail: "pref",
				},
			]);
		savePassiveFindings(db, flowId, findings);
		expect(savePassiveFindings(db, flowId, findings)).toBe(2);
		expect(
			/** @type {unknown[]} */ (
				db.prepare("SELECT * FROM passive_finding").all()
			),
		).toHaveLength(2);
	});
});
