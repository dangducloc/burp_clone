import { describe, expect, it } from "vitest";
import { openDb } from "../engine/store/repo.js";
import { toCurl, toPython } from "../engine/tools/export/index.js";
import { createApiTestApp } from "./helpers/api.js";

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
		// the body travels base64 so the bytes stay exact
		expect(code).toContain(
			Buffer.from('{"email":"a@b.c","password":"hunter2"}').toString("base64"),
		);
	});

	it("curl keeps duplicate headers as duplicate -H flags", () => {
		const code = toCurl(POST);
		expect(code).toContain("-H 'X-Debug: 1'");
		expect(code).toContain("-H 'X-Debug: 2'");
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

	it("curl keeps an IPv6 host intact", () => {
		const ipv6 = Buffer.from(
			"GET /x HTTP/1.1\r\nHost: [::1]:8080\r\n\r\n",
			"latin1",
		);
		expect(toCurl(ipv6)).toContain("'http://[::1]:8080/x'");
	});

	it("python keeps duplicate headers (http.client path)", () => {
		const code = toPython(POST);
		expect(code).toContain("import http.client");
		expect(code).toContain('conn = http.client.HTTPConnection("lab", 3000)');
		expect(code).toContain('conn.putheader("X-Debug", "1")');
		expect(code).toContain('conn.putheader("X-Debug", "2")');
		expect(code).toContain(
			Buffer.from('{"email":"a@b.c","password":"hunter2"}').toString("base64"),
		);
	});

	it("python uses requests when no header is duplicated", () => {
		const simple = Buffer.from(
			"GET /x HTTP/1.1\r\nHost: lab\r\nX-A: 1\r\n\r\n",
			"latin1",
		);
		const code = toPython(simple);
		expect(code).toContain("import requests");
		expect(code).toContain('url = "http://lab/x"');
		expect(code).toContain("verify=False");
	});

	it("https flows export with the https scheme when asked", () => {
		const get = Buffer.from("GET / HTTP/1.1\r\nHost: lab\r\n\r\n", "latin1");
		const code = toCurl(get, { scheme: "https" });
		expect(code).toContain("https://lab/");
		// the lab MITMs TLS — the leaf cert is self-signed
		expect(code).toContain("-k");
	});

	it("a binary body survives the export byte-exact", () => {
		const binary = Buffer.concat([
			Buffer.from("POST /x HTTP/1.1\r\nHost: lab\r\n\r\n", "latin1"),
			Buffer.from([0xff, 0xfe, 0x00, 0x80]),
		]);
		const b64 = Buffer.from("\xff\xfe\x00\x80", "latin1").toString("base64");
		expect(toCurl(binary)).toContain(b64);
		expect(toPython(binary)).toContain(b64);
	});

	it("a chunked request is de-framed before export", () => {
		const chunked = Buffer.from(
			[
				"POST /x HTTP/1.1",
				"Host: lab",
				"Transfer-Encoding: chunked",
				"",
				"5",
				"hello",
				"0",
				"",
				"",
			].join("\r\n"),
			"latin1",
		);
		const code = toCurl(chunked);
		// no chunk framing left, no Transfer-Encoding header
		expect(code).not.toContain("Transfer-Encoding");
		expect(code).toContain(Buffer.from("hello").toString("base64"));
	});

	it("POST /v1/export returns the code for a stored flow", async () => {
		const db = openDb(":memory:");
		const app = createApiTestApp({ db });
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

	it("POST /v1/export uses the flow's own scheme", async () => {
		const db = openDb(":memory:");
		const app = createApiTestApp({ db });
		const { createFlow } = await import("../engine/store/repo.js");
		const flowId = createFlow(db, {
			source: "proxy",
			scheme: "https",
			host: "lab",
			port: 443,
			method: "GET",
			target: "/login",
			reqHead: Buffer.from("GET /login HTTP/1.1\r\nHost: lab\r\n\r\n"),
		});
		const res = await app.inject({
			method: "POST",
			url: "/v1/export",
			payload: { flow_id: flowId, format: "curl" },
		});
		expect(res.json().code).toContain("https://lab/login");
	});
});
