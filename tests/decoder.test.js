import { describe, expect, it } from "vitest";
import { decodeJwt, transform } from "../engine/tools/decoder.js";

describe("decoder (M6)", () => {
	it("base64 round-trips binary bytes", () => {
		const input = Buffer.from([0, 1, 2, 255, 254]);
		const enc = transform("base64", "encode", input);
		expect(enc.output.toString("utf8")).toBe(input.toString("base64"));
		const dec = transform("base64", "decode", enc.output);
		expect(dec.output.equals(input)).toBe(true);
	});

	it("base64 decode rejects non-base64 input", () => {
		expect(() =>
			transform("base64", "decode", Buffer.from("not base64 !!", "utf8")),
		).toThrow();
	});

	it("hex round-trips and tolerates 0x prefixes and spaces", () => {
		const input = Buffer.from("abc", "utf8");
		const enc = transform("hex", "encode", input);
		expect(enc.output.toString("utf8")).toBe("616263");
		const dec = transform("hex", "decode", Buffer.from("0x61 62 63", "utf8"));
		expect(dec.output.toString("utf8")).toBe("abc");
		expect(() =>
			transform("hex", "decode", Buffer.from("abc", "utf8")),
		).toThrow();
	});

	it("url decode handles percent-encoding and plus-as-space", () => {
		const dec = transform("url", "decode", Buffer.from("%41%42+a%20b", "utf8"));
		expect(dec.output.toString("utf8")).toBe("AB a b");
		const enc = transform("url", "encode", Buffer.from("AB a b", "utf8"));
		expect(enc.output.toString("utf8")).toBe("AB%20a%20b");
	});

	it("html encode/decode round-trips the five named entities", () => {
		const AMP = String.fromCharCode(38);
		const input = Buffer.from(`<a href="x">&'</a>`, "utf8");
		const enc = transform("html", "encode", input);
		expect(enc.output.toString("utf8")).toBe(
			`${AMP}lt;a href=${AMP}quot;x${AMP}quot;${AMP}gt;${AMP}amp;${AMP}apos;${AMP}lt;/a${AMP}gt;`,
		);
		const dec = transform("html", "decode", enc.output);
		expect(dec.output.toString("utf8")).toBe(input.toString("utf8"));
	});

	it("html decode resolves numeric and hex entities", () => {
		const dec = transform(
			"html",
			"decode",
			Buffer.from("&#65;&#x42;&#43;", "utf8"),
		);
		expect(dec.output.toString("utf8")).toBe("AB+");
	});

	it("gzip round-trips", () => {
		const input = Buffer.from("hello world".repeat(100), "utf8");
		const enc = transform("gzip", "encode", input);
		expect(enc.output.length).toBeLessThan(input.length);
		const dec = transform("gzip", "decode", enc.output);
		expect(dec.output.toString("utf8")).toBe(input.toString("utf8"));
		expect(() =>
			transform("gzip", "decode", Buffer.from("not gzip", "utf8")),
		).toThrow();
	});

	it("bounds gzip decompression output", () => {
		const encoded = transform(
			"gzip",
			"encode",
			Buffer.alloc(11 * 1024 * 1024, 0x61),
		);
		expect(() => transform("gzip", "decode", encoded.output)).toThrow();
	});

	it("decodes a JWT header and payload without verifying the signature", () => {
		/** @param {unknown} obj */
		const b64url = (obj) =>
			Buffer.from(JSON.stringify(obj), "utf8")
				.toString("base64")
				.replace(/\+/g, "-")
				.replace(/\//g, "_")
				.replace(/=+$/, "");
		const token = [
			b64url({ alg: "HS256", typ: "JWT" }),
			b64url({ sub: "123", admin: false }),
			"sig-nature",
		].join(".");

		const out = transform("jwt", "decode", Buffer.from(token, "utf8"));
		const parsed = JSON.parse(out.output.toString("utf8"));
		expect(parsed.header).toEqual({ alg: "HS256", typ: "JWT" });
		expect(parsed.payload).toEqual({ sub: "123", admin: false });
		expect(out.json).toEqual({
			header: { alg: "HS256", typ: "JWT" },
			payload: { sub: "123", admin: false },
		});
		expect(decodeJwt("a.b").signature_b64).toBeNull();
		expect(() => decodeJwt("no-dots-here")).toThrow();
	});

	it("rejects unsupported op/direction combos", () => {
		expect(() => transform("jwt", "encode", Buffer.from("x", "utf8"))).toThrow(
			/does not support/,
		);
	});
});
