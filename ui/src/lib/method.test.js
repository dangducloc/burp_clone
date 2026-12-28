// The Repeater method switch rewrites the request-line method, moves URL
// query params into the body for body methods, and keeps framing headers
// honest (adds Content-Length/Content-Type, drops body for head-only methods).
import { describe, expect, it } from "vitest";
import { HTTP_METHODS, switchRequestMethod, withRequestMethod } from "./method";

describe("repeater method switch", () => {
	it("exposes the full 9-method matrix", () => {
		expect([...HTTP_METHODS]).toEqual([
			"GET",
			"HEAD",
			"OPTIONS",
			"POST",
			"PUT",
			"PATCH",
			"DELETE",
			"TRACE",
			"CONNECT",
		]);
	});

	it("rewrites only line 1's method and keeps every other byte", () => {
		const req =
			"GET /api/items?a=1 HTTP/1.1\r\nHost: app.lab.local\r\nContent-Length: 10\r\n\r\nPOST /body";
		expect(withRequestMethod(req, "OPTIONS")).toBe(
			"OPTIONS /api/items?a=1 HTTP/1.1\r\nHost: app.lab.local\r\nContent-Length: 10\r\n\r\nPOST /body",
		);
	});

	it("adds Content-Length: 0 (no Content-Type) for an empty GET -> POST", () => {
		const req = "GET /api/items HTTP/1.1\r\nHost: app.lab.local\r\n\r\n";
		expect(switchRequestMethod(req, "POST")).toBe(
			"POST /api/items HTTP/1.1\r\nContent-Length: 0\r\nHost: app.lab.local\r\n\r\n",
		);
	});

	it("moves URL query params into a form body when switching to POST/PUT/PATCH", () => {
		const req =
			"GET /api/items?page=2&q=hello%20world HTTP/1.1\r\nHost: app.lab.local\r\n\r\n";
		expect(switchRequestMethod(req, "POST")).toBe(
			"POST /api/items HTTP/1.1\r\nContent-Length: 22\r\nHost: app.lab.local\r\nContent-Type: application/x-www-form-urlencoded\r\n\r\npage=2&q=hello%20world",
		);
		expect(switchRequestMethod(req, "PUT")).toContain(
			"PUT /api/items HTTP/1.1\r\n",
		);
		expect(switchRequestMethod(req, "PATCH")).toContain(
			"\r\n\r\npage=2&q=hello%20world",
		);
	});

	it("replaces a stale Content-Type when moving query params to the body", () => {
		const req =
			"GET /api/items?a=1 HTTP/1.1\r\nHost: a\r\nContent-Type: application/json\r\n\r\n";
		expect(switchRequestMethod(req, "PUT")).toBe(
			"PUT /api/items HTTP/1.1\r\nContent-Length: 3\r\nHost: a\r\nContent-Type: application/x-www-form-urlencoded\r\n\r\na=1",
		);
	});

	it("keeps query params on the URL when a body already exists", () => {
		const req =
			'GET /api/items?a=1 HTTP/1.1\r\nHost: a\r\nContent-Type: application/json\r\n\r\n{"x":1}';
		expect(switchRequestMethod(req, "POST")).toBe(
			'POST /api/items?a=1 HTTP/1.1\r\nContent-Length: 7\r\nHost: a\r\nContent-Type: application/json\r\n\r\n{"x":1}',
		);
	});

	it("moves LF-only query params into the body too", () => {
		const req = "GET /api/items?a=1&b=2 HTTP/1.1\nHost: a\n\n";
		expect(switchRequestMethod(req, "PUT")).toBe(
			"PUT /api/items HTTP/1.1\nContent-Length: 7\nHost: a\nContent-Type: application/x-www-form-urlencoded\n\na=1&b=2",
		);
	});

	it("infers Content-Type and recalculates Content-Length for a JSON body", () => {
		const req =
			"GET /api/items HTTP/1.1\r\nHost: app.lab.local\r\nContent-Length: 99\r\n\r\n" +
			'{"name":"x"}';
		expect(switchRequestMethod(req, "PUT")).toBe(
			"PUT /api/items HTTP/1.1\r\nHost: app.lab.local\r\nContent-Length: 12\r\nContent-Type: application/json\r\n\r\n" +
				'{"name":"x"}',
		);
	});

	it("keeps an existing Content-Type and only fixes Content-Length", () => {
		const req =
			"POST /submit HTTP/1.1\r\nContent-Type: application/json\r\nContent-Length: 1\r\nHost: app.lab.local\r\n\r\n{}";
		expect(switchRequestMethod(req, "PATCH")).toBe(
			"PATCH /submit HTTP/1.1\r\nContent-Type: application/json\r\nContent-Length: 2\r\nHost: app.lab.local\r\n\r\n{}",
		);
	});

	it("infers XML and form Content-Types when absent", () => {
		const xml = "POST /x HTTP/1.1\r\nHost: a\r\n\r\n<root/>";
		expect(switchRequestMethod(xml, "PUT")).toContain(
			"Content-Type: application/xml",
		);
		const form = "POST /x HTTP/1.1\r\nHost: a\r\n\r\na=1&b=2";
		expect(switchRequestMethod(form, "PATCH")).toContain(
			"Content-Type: application/x-www-form-urlencoded",
		);
	});

	it("does not add Content-Length when Transfer-Encoding is present", () => {
		const req =
			"POST /x HTTP/1.1\r\nHost: a\r\nTransfer-Encoding: chunked\r\n\r\n1\r\na\r\n0\r\n\r\n";
		const out = switchRequestMethod(req, "PUT");
		expect(out).not.toContain("Content-Length");
		expect(out).toContain("Transfer-Encoding: chunked");
	});

	it("drops the body and framing headers for head-only methods", () => {
		const req =
			'POST /login HTTP/1.1\r\nHost: app.lab.local\r\nContent-Type: application/json\r\nContent-Length: 26\r\nTransfer-Encoding: chunked\r\nX-Keep: 1\r\n\r\n{"user":"admin"}';
		expect(switchRequestMethod(req, "GET")).toBe(
			"GET /login HTTP/1.1\r\nHost: app.lab.local\r\nX-Keep: 1\r\n\r\n",
		);
	});

	it("keeps LF line endings and a body's method text untouched", () => {
		const req =
			"POST /login HTTP/1.1\nHost: app.lab.local\nContent-Length: 13\n\nmethod=DELETE";
		expect(switchRequestMethod(req, "PUT")).toBe(
			"PUT /login HTTP/1.1\nHost: app.lab.local\nContent-Length: 13\nContent-Type: application/x-www-form-urlencoded\n\nmethod=DELETE",
		);
		expect(switchRequestMethod(req, "HEAD")).toBe(
			"HEAD /login HTTP/1.1\nHost: app.lab.local\n\n",
		);
	});

	it("is a no-op for the same method or text without a request line", () => {
		const req =
			"POST /login HTTP/1.1\r\nContent-Type: text/plain\r\nContent-Length: 3\r\n\r\nabc";
		expect(switchRequestMethod(req, "POST")).toBe(req);
		const headOnly = "GET /api/items HTTP/1.1\r\nHost: app.lab.local\r\n";
		expect(switchRequestMethod(headOnly, "OPTIONS")).toBe(
			"OPTIONS /api/items HTTP/1.1\r\nHost: app.lab.local\r\n",
		);
		expect(
			switchRequestMethod(
				"GET / HTTP/1.1\r\nHost: app.lab.local\r\n\r\n",
				"GET",
			),
		).toBe("GET / HTTP/1.1\r\nHost: app.lab.local\r\n\r\n");
		expect(switchRequestMethod("", "POST")).toBe("");
		expect(switchRequestMethod("not-a-request", "POST")).toBe("not-a-request");
	});
});
