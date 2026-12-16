import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { findHeader, parseRequestTarget } from "../engine/http/model.js";
import {
	findChunkedEnd,
	parseRequest,
	parseResponse,
	requestComplete,
	responseComplete,
} from "../engine/http/parser.js";
import {
	serialize,
	serializeForwardedRequest,
	serializeHead,
} from "../engine/http/serializer.js";

const CORPUS_DIR = join(import.meta.dirname, "corpus");
const corpusFiles = readdirSync(CORPUS_DIR).filter((f) => f.endsWith(".http"));

/** @param {string} name @returns {Buffer} */
function corpus(name) {
	return readFileSync(join(CORPUS_DIR, name));
}

describe("malformed corpus round-trips byte-exactly", () => {
	it.each(corpusFiles)("%s", (file) => {
		const buf = corpus(file);
		const parsed = parseRequest(buf, { defaultBody: "until-close" });
		expect(serialize(parsed).equals(buf.subarray(0, parsed.end))).toBe(true);
	});

	it("duplicate-content-length keeps both headers and warns", () => {
		const parsed = parseRequest(corpus("duplicate-content-length.http"), {
			defaultBody: "until-close",
		});
		expect(
			parsed.headers.filter((h) => h.name.toLowerCase() === "content-length"),
		).toHaveLength(2);
		expect(parsed.warnings).toContain("duplicate-content-length");
		expect(parsed.bodyRaw.toString()).toBe("hello");
	});

	it("conflicting-content-length frames on the first value and warns", () => {
		const parsed = parseRequest(corpus("conflicting-content-length.http"), {
			defaultBody: "until-close",
		});
		expect(parsed.warnings).toContain("conflicting-content-length");
		expect(parsed.contentLength).toBe(5);
	});

	it("lf-only keeps LF endings", () => {
		const parsed = parseRequest(corpus("lf-only.http"), {
			defaultBody: "until-close",
		});
		expect(parsed.startLine.eol.toString()).toBe("\n");
		expect(serialize(parsed).toString()).toBe(
			readFileSync(join(CORPUS_DIR, "lf-only.http"), "latin1"),
		);
	});

	it("extra-whitespace is preserved in raw and trimmed in views", () => {
		const parsed = parseRequest(corpus("extra-whitespace.http"), {
			defaultBody: "until-close",
		});
		expect(parsed.headers[0]?.raw.toString()).toContain(" :  ");
		expect(parsed.headers[0]?.name).toBe("Host");
		expect(parsed.headers[0]?.value).toBe("lab.local");
	});

	it("header-no-colon and obs-fold keep raw lines with warnings", () => {
		const noColon = parseRequest(corpus("header-no-colon.http"), {
			defaultBody: "until-close",
		});
		expect(noColon.warnings).toContain("header-without-colon");
		expect(noColon.headers[0]?.raw.toString()).toBe("WeirdHeader");
		const fold = parseRequest(corpus("obs-fold.http"), {
			defaultBody: "until-close",
		});
		expect(fold.headers[1]?.raw.toString()).toBe("  part2");
	});

	it("broken-chunked is flagged, body kept raw", () => {
		const parsed = parseRequest(corpus("broken-chunked.http"), {
			defaultBody: "until-close",
		});
		expect(parsed.bodyKind).toBe("chunked");
		expect(findChunkedEnd(parsed.bodyRaw)).toBe(-2);
	});

	it("missing-head-terminator keeps every byte after the start line", () => {
		const buf = corpus("missing-head-terminator.http");
		const parsed = parseRequest(buf, { defaultBody: "until-close" });
		expect(parsed.warnings).toContain("missing-head-terminator");
		expect(parsed.headers.some((h) => h.name === "Host")).toBe(true);
		expect(
			parsed.headers.some((h) =>
				h.raw.toString().includes("no-terminator-garbage"),
			),
		).toBe(true);
		expect(serialize(parsed).equals(buf)).toBe(true);
	});
});

describe("structural rebuild", () => {
	it("serializeHead rebuilds the head from parts without the original slice", () => {
		const buf = corpus("duplicate-content-length.http");
		const parsed = parseRequest(buf, { defaultBody: "until-close" });
		expect(serializeHead(parsed).equals(buf.subarray(0, parsed.headEnd))).toBe(
			true,
		);
	});

	it("forwarded request rewrites an absolute target to origin-form only", () => {
		const raw = Buffer.from(
			`GET http://lab.local:3000/path?q=1 HTTP/1.1\r\nHost: lab.local:3000\r\nX-Case: Kept\r\n\r\n`,
			"latin1",
		);
		const parsed = parseRequest(raw, { defaultBody: "none" });
		const forwarded = serializeForwardedRequest(parsed);
		const text = forwarded.toString("latin1");
		expect(text.startsWith("GET /path?q=1 HTTP/1.1\r\n")).toBe(true);
		expect(text).toContain("Host: lab.local:3000\r\n");
		expect(text).toContain("X-Case: Kept\r\n");
	});

	it("origin-form targets pass through untouched", () => {
		const raw = Buffer.from(
			`GET /already-origin HTTP/1.1\r\nHost: lab.local\r\n\r\n`,
			"latin1",
		);
		const parsed = parseRequest(raw, { defaultBody: "none" });
		expect(serializeForwardedRequest(parsed).toString("latin1")).toContain(
			"GET /already-origin HTTP/1.1",
		);
	});
});

describe("framing completion", () => {
	it("content-length waits for the full body", () => {
		const full = Buffer.from(
			`POST /x HTTP/1.1\r\nHost: a\r\nContent-Length: 5\r\n\r\nhello`,
			"latin1",
		);
		const complete = parseRequest(full, { defaultBody: "until-close" });
		expect(requestComplete(complete, complete.end)).toBe(true);
		const partial = parseRequest(
			Buffer.from(
				`POST /x HTTP/1.1\r\nHost: a\r\nContent-Length: 5\r\n\r\nhel`,
				"latin1",
			),
			{ defaultBody: "until-close" },
		);
		expect(requestComplete(partial, partial.end)).toBe(false);
	});

	it("chunked completes at the terminal chunk", () => {
		const complete = Buffer.from(
			`POST /x HTTP/1.1\r\nHost: a\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n0\r\n\r\n`,
			"latin1",
		);
		const parsed = parseRequest(complete, { defaultBody: "until-close" });
		expect(requestComplete(parsed, parsed.end)).toBe(true);
		const incomplete = parseRequest(
			Buffer.from(
				`POST /x HTTP/1.1\r\nHost: a\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhel`,
				"latin1",
			),
			{ defaultBody: "until-close" },
		);
		expect(requestComplete(incomplete, incomplete.end)).toBe(false);
	});

	it("HEAD and no-body statuses complete at the response head", () => {
		for (const status of [204, 304]) {
			const res = parseResponse(
				Buffer.from(
					`HTTP/1.1 ${status} X\r\nContent-Length: 999\r\n\r\n`,
					"latin1",
				),
			);
			expect(responseComplete(res, res.headEnd, false)).toBe(true);
		}
		const head = parseResponse(
			Buffer.from("HTTP/1.1 200 OK\r\nContent-Length: 999\r\n\r\n", "latin1"),
		);
		expect(responseComplete(head, head.headEnd, false, "HEAD")).toBe(true);
	});

	it("accepts chunk extensions while preserving the raw body", () => {
		const body = Buffer.from("4;ext=1\r\nWiki\r\n0\r\n\r\n", "latin1");
		expect(findChunkedEnd(body)).toBe(body.length);
		const res = parseResponse(
			Buffer.concat([
				Buffer.from("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n"),
				body,
			]),
		);
		expect(responseComplete(res, res.end, false)).toBe(true);
	});
});

describe("helpers", () => {
	it("findHeader is case-insensitive and returns the first value", () => {
		const parsed = parseRequest(corpus("duplicate-content-length.http"), {
			defaultBody: "until-close",
		});
		expect(findHeader(parsed.headers, "CONTENT-LENGTH")).toBe("5");
	});

	it("parseRequestTarget handles authority, port and default paths", () => {
		expect(parseRequestTarget("http://a.b:3000/x")).toEqual({
			absolute: true,
			host: "a.b",
			port: 3000,
			path: "/x",
		});
		expect(parseRequestTarget("http://a.b")).toEqual({
			absolute: true,
			host: "a.b",
			port: 80,
			path: "/",
		});
		expect(parseRequestTarget("/relative")).toEqual({
			absolute: false,
			host: null,
			port: null,
			path: "/relative",
		});
	});

	it("response parsing extracts status without touching bytes", () => {
		const buf = Buffer.from(
			`HTTP/1.1 404 Not Found\r\nContent-Length: 2\r\n\r\nno`,
			"latin1",
		);
		const parsed = parseResponse(buf);
		expect(parsed.statusCode).toBe(404);
		expect(parsed.reason).toBe("Not Found");
		expect(serialize(parsed).equals(buf)).toBe(true);
	});
});

describe("fast-check property: parse → serialize is byte-exact", () => {
	const charArb = fc.constantFrom(..."abcdefgh123-_".split(""));
	const wordArb = fc
		.array(charArb, { minLength: 1, maxLength: 8 })
		.map((a) => a.join(""));
	const headerArb = fc.oneof(
		fc
			.record({ name: wordArb, value: wordArb })
			.map((h) => `${h.name}: ${h.value}`),
		wordArb.map((w) => `${w}-no-colon`),
	);
	const messageArb = fc
		.record({
			method: wordArb,
			path: wordArb,
			headers: fc.array(headerArb, { maxLength: 4 }),
			eol: fc.constantFrom("\r\n", "\n"),
			body: fc.uint8Array({ maxLength: 32 }),
		})
		.map((m) =>
			Buffer.concat([
				Buffer.from(`${m.method} /${m.path} HTTP/1.1`, "latin1"),
				Buffer.from(m.eol, "latin1"),
				...m.headers.flatMap((h) => [
					Buffer.from(h, "latin1"),
					Buffer.from(m.eol, "latin1"),
				]),
				Buffer.from(m.eol, "latin1"),
				m.body,
			]),
		);

	it("round-trips arbitrary messages", () => {
		fc.assert(
			fc.property(messageArb, (buf) => {
				const parsed = parseRequest(buf, { defaultBody: "until-close" });
				expect(serialize(parsed).equals(buf.subarray(0, parsed.end))).toBe(
					true,
				);
			}),
			{ numRuns: 500 },
		);
	});

	it("rebuilds heads from parts for arbitrary messages", () => {
		fc.assert(
			fc.property(messageArb, (buf) => {
				const parsed = parseRequest(buf, { defaultBody: "until-close" });
				expect(
					serializeHead(parsed).equals(buf.subarray(0, parsed.headEnd)),
				).toBe(true);
			}),
			{ numRuns: 500 },
		);
	});
});
