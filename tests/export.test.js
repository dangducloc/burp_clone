import { describe, expect, it } from "vitest";
import { createApiApp } from "../engine/api/rest.js";
import { openDb } from "../engine/store/repo.js";
import { toCurl, toPython } from "../engine/tools/export/index.js";

const POST = Buffer.from(
	[
		"POST /rest/user/login HTTP/1.1",
		"Host: lab:3000",
		"Content-Type: application/json",
		"Cookie: sid=abc",
		"X-Debug: 1",
		"X-Debug: 2",
		"",
		'{"email":"a@b.c","password":"hunter2"}',
	].join("\r\n"),
	"latin1",
);

describe("export to curl / python", () => {
	it("curl keeps method, URL, headers and body", () => {
		const code = toCurl(POST);
		expect(code).toContain("curl -i -X POST 'http://lab:3000/rest/user/login'");
		expect(code).toContain("-H 'Content-Type: application/json'");
		expect(code).toContain("-H 'Cookie: sid=abc'");
		// no Content-Length — curl re-frames it
		expect(code).not.toContain("content-length");
		expect(code).toContain("hunter2");
	});

	it("curl handles an absolute-form (proxy) request target", () => {
		const absolute = Buffer.from(
			["GET http://lab:4280/login.php HTTP/1.1", "Host: lab:4280", "", ""].join(
				"\r\n",
			),
			"latin1",
		);
		const code = toCurl(absolute);
		expect(code).toContain("'http://lab:4280/login.php'");
		// Host is implied by the URL
		expect(code).not.toContain("-H 'Host");
	});

	it("python emits a requests.request call with headers", () => {
		const code = toPython(POST);
		expect(code).toContain("import requests");
		expect(code).toContain('url = "http://lab:3000/rest/user/login"');
		expect(code).toContain('"Content-Type": "application/json"');
		expect(code).toContain("verify=False");
		expect(code).toContain("hunter2");
	});

	it("https flows export with the https scheme when asked", () => {
		const get = Buffer.from("GET / HTTP/1.1\r\nHost: lab\r\n\r\n", "latin1");
		const code = toCurl(get, { scheme: "https" });
		expect(code).toContain("https://lab/");
	});

	it("POST /v1/export returns the code for a stored flow", async () => {
		const db = openDb(":memory:");
		const app = createApiApp({ db });
		const { createFlow } = await import("../engine/store/repo.js");
		const flowId = createFlow(db, {
			source: "repeater",
			scheme: "http",
			host: "lab",
			port: 3000,
			method: "POST",
			target: "/rest/user/login",
			reqHead: POST,
		});
		const res = await app.inject({
			method: "POST",
			url: "/v1/export",
			payload: { flow_id: flowId, format: "curl" },
		});
		expect(res.statusCode).toBe(200);
		expect(res.json().code).toContain("curl -i -X POST");

		const missing = await app.inject({
			method: "POST",
			url: "/v1/export",
			payload: { flow_id: 999999, format: "curl" },
		});
		expect(missing.statusCode).toBe(404);
		const bad = await app.inject({
			method: "POST",
			url: "/v1/export",
			payload: { flow_id: flowId, format: "httpie" },
		});
		expect(bad.statusCode).toBe(400);
	});
});
