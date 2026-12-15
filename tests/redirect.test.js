import { describe, expect, it } from "vitest";
import { parseRequest } from "../engine/http/parser.js";
import {
	buildRedirectRequest,
	nextHop,
	resolveLocation,
} from "../engine/pipeline/redirect.js";

/** @param {string} head @param {string} [body] */
function rawReq(head, body = "") {
	return Buffer.from(head + body, "latin1");
}

/** @param {number} status @param {string} location */
function redirectRes(status, location) {
	return {
		status,
		resRaw: Buffer.from(
			`HTTP/1.1 ${status} X\r\nLocation: ${location}\r\nContent-Length: 0\r\n\r\n`,
			"latin1",
		),
	};
}

/** @type {{ scheme: "http" | "https", host: string, port: number, path: string }} */
const routed = {
	scheme: "http",
	host: "origin.test",
	port: 8080,
	path: "/a/b",
};

describe("resolveLocation", () => {
	it("resolves absolute http and https URLs", () => {
		expect(resolveLocation("http://other.test/x?q=1", routed)).toEqual({
			scheme: "http",
			host: "other.test",
			port: 80,
			path: "/x?q=1",
		});
		expect(resolveLocation("https://secure.test:8443/login", routed)).toEqual({
			scheme: "https",
			host: "secure.test",
			port: 8443,
			path: "/login",
		});
	});

	it("resolves relative references against the route that was just sent", () => {
		// root-relative
		expect(resolveLocation("/root", routed)?.path).toBe("/root");
		// directory-relative ../ climbs out of the current segment's directory
		expect(resolveLocation("../up", routed)).toEqual({
			scheme: "http",
			host: "origin.test",
			port: 8080,
			path: "/up",
		});
		// bare name is a sibling of the current "directory"
		expect(resolveLocation("sibling", routed)?.path).toBe("/a/sibling");
		// query-only keeps the current path, replaces the query
		expect(resolveLocation("?q=2", routed)?.path).toBe("/a/b?q=2");
		// protocol-relative keeps the current scheme
		expect(resolveLocation("//other.test/p", routed)).toEqual({
			scheme: "http",
			host: "other.test",
			port: 80,
			path: "/p",
		});
	});

	it("strips fragments and surrounding whitespace", () => {
		expect(resolveLocation("/x#frag", routed)?.path).toBe("/x");
		expect(resolveLocation("  /x  \r\n", routed)?.path).toBe("/x");
	});

	it("brackets IPv6 hosts coming back from an absolute URL", () => {
		const next = resolveLocation("http://[::1]:8080/x", {
			scheme: "http",
			host: "origin.test",
			port: 8080,
			path: "/",
		});
		expect(next?.host).toBe("::1");
		expect(next?.port).toBe(8080);
	});

	it("returns null for unfollowable locations instead of throwing", () => {
		expect(resolveLocation("http://", routed)).toBeNull();
		expect(resolveLocation("http://exa mple.test/", routed)).toBeNull();
		expect(resolveLocation("ftp://files.test/x", routed)).toBeNull();
		expect(resolveLocation("data:text/html,hi", routed)).toBeNull();
		expect(resolveLocation("mailto:a@b.test", routed)).toBeNull();
		expect(resolveLocation("", routed)).toBeNull();
	});
});

describe("buildRedirectRequest", () => {
	it("keeps method and body for 307/308 — including PATCH/DELETE bodies", () => {
		const req = parseOf(
			rawReq(
				"PATCH /a/b HTTP/1.1\r\nHost: origin.test:8080\r\nContent-Type: application/json\r\nContent-Length: 11\r\n\r\n",
				'{"patch":1}',
			),
		);
		const out = buildRedirectRequest(req, {
			method: "PATCH",
			scheme: "http",
			host: "origin.test",
			port: 8080,
			path: "/a/c",
		}).toString("latin1");
		expect(out).toContain("PATCH /a/c HTTP/1.1");
		expect(out).toContain('{"patch":1}');
		expect(out).toContain("Content-Length: 11");
	});

	it("degrades to GET and drops the body + framing for 301/302/303", () => {
		const req = parseOf(
			rawReq(
				"POST /a/b HTTP/1.1\r\nHost: origin.test:8080\r\nContent-Type: application/json\r\nContent-Length: 12\r\nTransfer-Encoding: chunked\r\n\r\n",
				'{"post":999}',
			),
		);
		const out = buildRedirectRequest(req, {
			method: "GET",
			scheme: "http",
			host: "origin.test",
			port: 8080,
			path: "/a/c",
		}).toString("latin1");
		expect(out).toContain("GET /a/c HTTP/1.1");
		expect(out).not.toContain("Content-Length");
		expect(out).not.toContain("Transfer-Encoding");
		expect(out).not.toContain('{"post":999}');
		// unrelated headers survive verbatim
		expect(out).toContain("Content-Type: application/json");
	});

	it("writes an IPv6 Host header with brackets and the port", () => {
		const req = parseOf(
			rawReq("GET /x HTTP/1.1\r\nHost: origin.test:8080\r\n\r\n"),
		);
		const out = buildRedirectRequest(req, {
			method: "GET",
			scheme: "http",
			host: "::1",
			port: 8080,
			path: "/x",
		}).toString("latin1");
		expect(out).toContain("Host: [::1]:8080");
	});

	it("omits default ports from the Host header", () => {
		const req = parseOf(
			rawReq("GET /x HTTP/1.1\r\nHost: origin.test:8080\r\n\r\n"),
		);
		const out = buildRedirectRequest(req, {
			method: "GET",
			scheme: "https",
			host: "origin.test",
			port: 443,
			path: "/x",
		}).toString("latin1");
		expect(out).toContain("Host: origin.test\r\n");
	});
});

describe("nextHop", () => {
	it("returns null for non-redirects and redirect responses without a location", () => {
		const raw = rawReq("GET /a/b HTTP/1.1\r\nHost: origin.test:8080\r\n\r\n");
		expect(
			nextHop(raw, { status: 200, resRaw: Buffer.alloc(0) }, routed),
		).toBeNull();
		expect(
			nextHop(
				raw,
				{
					status: 302,
					resRaw: Buffer.from("HTTP/1.1 302 X\r\nContent-Length: 0\r\n\r\n"),
				},
				routed,
			),
		).toBeNull();
		expect(
			nextHop(
				raw,
				{
					status: 302,
					resRaw: Buffer.from("HTTP/1.1 302 X\r\nLocation:   \r\n\r\n"),
				},
				routed,
			),
		).toBeNull();
	});

	it("builds the hop and a loop-detection key covering method + route + path", () => {
		const raw = rawReq("GET /a/b HTTP/1.1\r\nHost: origin.test:8080\r\n\r\n");
		const next = nextHop(raw, redirectRes(302, "../up"), routed);
		expect(next?.raw.toString("latin1")).toContain("GET /up HTTP/1.1");
		expect(next?.key).toBe("GET http://origin.test:8080/up");
		expect(next?.scheme).toBe("http");
		expect(next?.port).toBe(8080);
	});

	it("strips credential headers when the next hop changes origin", () => {
		const raw = rawReq(
			"GET /a/b HTTP/1.1\r\nHost: origin.test:8080\r\nAuthorization: Bearer secret\r\nProxy-Authorization: Basic secret\r\nCookie: sid=secret\r\nX-Keep: yes\r\n\r\n",
		);
		const next = nextHop(
			raw,
			redirectRes(302, "https://other.test/private"),
			routed,
		);
		const text = next?.raw.toString("latin1") ?? "";
		expect(text).not.toContain("Authorization:");
		expect(text).not.toContain("Cookie:");
		expect(text).toContain("X-Keep: yes");
	});

	it("keeps credential headers on a same-origin redirect", () => {
		const raw = rawReq(
			"GET /a/b HTTP/1.1\r\nHost: origin.test:8080\r\nAuthorization: Bearer secret\r\nCookie: sid=secret\r\n\r\n",
		);
		const next = nextHop(raw, redirectRes(302, "/next"), routed);
		const text = next?.raw.toString("latin1") ?? "";
		expect(text).toContain("Authorization: Bearer secret");
		expect(text).toContain("Cookie: sid=secret");
	});

	it("returns null (not a crash) when the Location cannot be resolved", () => {
		const raw = rawReq("GET /a/b HTTP/1.1\r\nHost: origin.test:8080\r\n\r\n");
		expect(nextHop(raw, redirectRes(302, "http://"), routed)).toBeNull();
	});
});

/**
 * Parses a request head the same way nextHop does (the redirect code needs
 * headers + body, so the unit tests go through the real parser).
 * @param {Buffer} raw
 */
function parseOf(raw) {
	return parseRequest(raw);
}
