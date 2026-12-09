import { describe, expect, it } from "vitest";
import {
	cookieHeaderFor,
	createCookieJar,
	storeFromResponse,
	withCookieHeader,
} from "../engine/pipeline/cookies.js";

const routed = { host: "app.test", port: 8080, path: "/login", scheme: "http" };

/** @param {string} head @param {string} [body] */
function rawReq(head, body = "") {
	return Buffer.from(head + body, "latin1");
}

/** @param {string[]} setCookies */
function resWith(setCookies) {
	const lines = ["HTTP/1.1 302 Found"];
	for (const sc of setCookies) lines.push(`Set-Cookie: ${sc}`);
	lines.push("Content-Length: 0", "", "");
	return Buffer.from(lines.join("\r\n"), "latin1");
}

/** A jar with one plain session cookie stored from a response. */
function jarWithSID() {
	const jar = createCookieJar(
		rawReq("GET /login HTTP/1.1\r\nHost: app.test:8080\r\n\r\n"),
		routed,
	);
	storeFromResponse(jar, resWith(["SID=abc; Path=/"]), routed);
	return jar;
}

describe("createCookieJar", () => {
	it("seeds from the request's own Cookie header", () => {
		const jar = createCookieJar(
			rawReq(
				"GET /login HTTP/1.1\r\nHost: app.test:8080\r\nCookie: U=me; theme=dark\r\n\r\n",
			),
			routed,
		);
		expect(
			cookieHeaderFor(jar, {
				host: "app.test",
				path: "/login",
				scheme: "http",
			}),
		).toBe("U=me; theme=dark");
	});

	it("starts empty without a Cookie header", () => {
		const jar = createCookieJar(
			rawReq("GET /login HTTP/1.1\r\nHost: app.test:8080\r\n\r\n"),
			routed,
		);
		expect(
			cookieHeaderFor(jar, {
				host: "app.test",
				path: "/login",
				scheme: "http",
			}),
		).toBeNull();
	});
});

describe("storeFromResponse", () => {
	it("stores a Set-Cookie and honours Path/Secure/Domain attributes", () => {
		const jar = jarWithSID();
		storeFromResponse(
			jar,
			resWith(["A=1", "B=2; Secure", "C=3; Domain=app.test; Path=/deep"]),
			routed,
		);
		expect(
			cookieHeaderFor(jar, { host: "app.test", path: "/", scheme: "http" }),
		).toBe("SID=abc; A=1"); // B is Secure-only, C is Path=/deep-scoped
		expect(
			cookieHeaderFor(jar, {
				host: "app.test",
				path: "/deep/x",
				scheme: "https",
			}),
		).toBe("SID=abc; A=1; B=2; C=3");
	});

	it("replaces an existing cookie with the same name", () => {
		const jar = jarWithSID();
		storeFromResponse(jar, resWith(["SID=new; Path=/"]), routed);
		expect(
			cookieHeaderFor(jar, { host: "app.test", path: "/", scheme: "http" }),
		).toBe("SID=new");
	});

	it("deletes on Max-Age=0 and on a past Expires", () => {
		const jar = jarWithSID();
		storeFromResponse(jar, resWith(["SID=abc; Path=/; Max-Age=0"]), routed);
		expect(
			cookieHeaderFor(jar, { host: "app.test", path: "/", scheme: "http" }),
		).toBeNull();
		storeFromResponse(jar, resWith(["SID=abc; Path=/"]), routed);
		storeFromResponse(
			jar,
			resWith(["SID=abc; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT"]),
			routed,
		);
		expect(
			cookieHeaderFor(jar, { host: "app.test", path: "/", scheme: "http" }),
		).toBeNull();
	});

	it("rejects a Domain attribute that does not cover the sending host", () => {
		const jar = jarWithSID();
		storeFromResponse(jar, resWith(["E=1; Domain=other.test"]), routed);
		expect(
			cookieHeaderFor(jar, { host: "other.test", path: "/", scheme: "http" }),
		).toBeNull();
		expect(
			cookieHeaderFor(jar, { host: "app.test", path: "/", scheme: "http" }),
		).toBe("SID=abc");
	});
});

describe("cookieHeaderFor", () => {
	it("applies RFC 6265 path-match (default path is the request directory)", () => {
		// /login -> default path "/" -> matches everything
		const jar = jarWithSID();
		expect(
			cookieHeaderFor(jar, {
				host: "app.test",
				path: "/any/where",
				scheme: "http",
			}),
		).toBe("SID=abc");

		// a cookie set from /a/b defaults to path /a -> not sent to /other
		const deep = createCookieJar(
			rawReq("GET /a/b HTTP/1.1\r\nHost: app.test:8080\r\n\r\n"),
			{ host: "app.test", path: "/a/b" },
		);
		storeFromResponse(deep, resWith(["P=1"]), {
			host: "app.test",
			path: "/a/b",
		});
		expect(
			cookieHeaderFor(deep, {
				host: "app.test",
				path: "/a/other",
				scheme: "http",
			}),
		).toBe("P=1");
		expect(
			cookieHeaderFor(deep, {
				host: "app.test",
				path: "/other",
				scheme: "http",
			}),
		).toBeNull();
	});

	it("never sends a Secure cookie over http", () => {
		const jar = jarWithSID();
		storeFromResponse(jar, resWith(["S=1; Secure"]), routed);
		expect(
			cookieHeaderFor(jar, { host: "app.test", path: "/", scheme: "http" }),
		).toBe("SID=abc");
		expect(
			cookieHeaderFor(jar, { host: "app.test", path: "/", scheme: "https" }),
		).toBe("SID=abc; S=1");
	});

	it("treats host-only cookies as exact-host and domain cookies as suffix-matching", () => {
		const jar = jarWithSID(); // host-only (no Domain attr)
		expect(
			cookieHeaderFor(jar, { host: "sub.app.test", path: "/", scheme: "http" }),
		).toBeNull();
		storeFromResponse(jar, resWith(["D=1; Domain=app.test"]), routed);
		expect(
			cookieHeaderFor(jar, { host: "sub.app.test", path: "/", scheme: "http" }),
		).toBe("D=1");
	});
});

describe("withCookieHeader", () => {
	it("inserts the Cookie header after Host and preserves the body", () => {
		const raw = Buffer.from(
			"GET /app HTTP/1.1\r\nHost: app.test:8080\r\nAccept: */*\r\n\r\nbody-bytes",
			"latin1",
		);
		const out = withCookieHeader(raw, "SID=abc").toString("latin1");
		expect(out).toBe(
			"GET /app HTTP/1.1\r\nHost: app.test:8080\r\nCookie: SID=abc\r\nAccept: */*\r\n\r\nbody-bytes",
		);
	});

	it("replaces an inherited Cookie header with the jar's value", () => {
		const raw = Buffer.from(
			"GET /app HTTP/1.1\r\nHost: app.test:8080\r\nCookie: old=1\r\n\r\n",
			"latin1",
		);
		const out = withCookieHeader(raw, "SID=abc").toString("latin1");
		expect(out).toContain("Cookie: SID=abc");
		expect(out).not.toContain("old=1");
	});

	it("strips Cookie headers when the jar matches nothing", () => {
		const raw = Buffer.from(
			"GET /app HTTP/1.1\r\nHost: app.test:8080\r\nCookie: old=1\r\n\r\n",
			"latin1",
		);
		const out = withCookieHeader(raw, null).toString("latin1");
		expect(out).not.toContain("Cookie:");
	});
});
