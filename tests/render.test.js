import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
	buildPreview,
	decodeBytes,
	detectCharset,
	flowBaseUrl,
	injectBase,
	looksLikeImage,
	prepareDocument,
	sniffImageType,
	stripMetaPolicies,
} from "../engine/render/index.js";
import { createFlow, finishFlow, openDb } from "../engine/store/repo.js";
import { createApiTestApp } from "./helpers/api.js";

/**
 * Records a finished flow with a fixed response.
 * @param {import("better-sqlite3").Database} db
 * @param {{ host?: string, port?: number, target?: string, resHead?: string, resBody?: Buffer | string, resContentType?: string | null }} flow
 * @returns {number} the flow id
 */
function addFlow(db, flow) {
	const target = flow.target ?? "/";
	const host = flow.host ?? "lab.local";
	const port = flow.port ?? 80;
	const resHead =
		flow.resHead ?? "HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n";
	const id = createFlow(db, {
		source: "proxy",
		scheme: "http",
		host,
		port,
		method: "GET",
		target,
		reqHead: Buffer.from(
			`GET ${target} HTTP/1.1\r\nHost: ${host}\r\n\r\n`,
			"latin1",
		),
		inScope: true,
	});
	const body =
		typeof flow.resBody === "string"
			? Buffer.from(flow.resBody, "latin1")
			: (flow.resBody ?? Buffer.alloc(0));
	finishFlow(db, id, {
		state: "complete",
		status: 200,
		resHead: Buffer.from(resHead, "latin1"),
		resBody: {
			inline: body,
			ref: null,
			len: body.length,
			seen: null,
			truncated: 0,
		},
		resContentType: flow.resContentType ?? null,
	});
	return id;
}

describe("render charset detection", () => {
	it("prefers the HTTP charset over the document meta", () => {
		const bytes = Buffer.from('<meta charset="utf-8"><p>x</p>', "latin1");
		expect(detectCharset("text/html; charset=iso-8859-1", bytes)).toBe(
			"iso-8859-1",
		);
	});

	it("falls back to the document meta, then to utf-8", () => {
		const meta = Buffer.from('<meta charset="windows-1252">', "latin1");
		expect(detectCharset("text/html", meta)).toBe("windows-1252");
		expect(detectCharset("text/html", Buffer.from("<p>x</p>"))).toBe("utf-8");
	});

	it("honours a byte order mark above everything else", () => {
		const bytes = Buffer.concat([
			Buffer.from([0xef, 0xbb, 0xbf]),
			Buffer.from("<p>x</p>", "latin1"),
		]);
		expect(detectCharset("text/html; charset=iso-8859-1", bytes)).toBe("utf-8");
	});

	it("decodes bytes with the declared charset", () => {
		const bytes = Buffer.from([0x63, 0x61, 0x66, 0xe9]);
		expect(decodeBytes(bytes, "iso-8859-1")).toBe("café");
	});

	it("falls back to windows-1252 for invalid utf-8", () => {
		expect(decodeBytes(Buffer.from([0xff]), "utf-8")).toBe("ÿ");
	});
});

describe("render document preparation", () => {
	it("injects a base into the head", () => {
		const html = "<html><head><title>x</title></head><body></body></html>";
		expect(injectBase(html, "http://lab.local/a/")).toContain(
			'<head><base href="http://lab.local/a/">',
		);
	});

	it("keeps a base the document already declares", () => {
		const html = '<html><head><base href="/own/"></head></html>';
		expect(injectBase(html, "http://lab.local/a/")).toBe(html);
	});

	it("drops the document CSP and refresh meta", () => {
		const html =
			'<html><head><meta http-equiv="Content-Security-Policy" content="default-src \'self\'"><meta http-equiv="refresh" content="0"></head></html>';
		const out = stripMetaPolicies(html);
		expect(out).not.toContain("Content-Security-Policy");
		expect(out).not.toContain("refresh");
	});

	it("prepares a document in one step", () => {
		const out = prepareDocument("<html><head></head><body>hi</body></html>", {
			baseUrl: "http://lab.local/",
		});
		expect(out).toContain('<base href="http://lab.local/">');
	});
});

describe("render preview", () => {
	it("builds a base URL from the flow's request", () => {
		expect(
			flowBaseUrl({
				scheme: "http",
				host: "lab.local",
				port: 80,
				target: "/a/b?x=1",
			}),
		).toBe("http://lab.local/a/");
		expect(
			flowBaseUrl({
				scheme: "https",
				host: "lab.local",
				port: 8443,
				target: "/",
			}),
		).toBe("https://lab.local:8443/");
	});

	it("previews html documents and injects the base", () => {
		const preview = buildPreview({
			body: Buffer.from("<html><head></head><body>hi</body></html>"),
			contentType: "text/html; charset=utf-8",
			baseUrl: "http://lab.local/",
		});
		expect(preview?.kind).toBe("html");
		expect(preview?.contentType).toBe("text/html; charset=utf-8");
		expect(preview?.body).toContain('<base href="http://lab.local/">');
	});

	it("passes images through with their own type", () => {
		const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
		const preview = buildPreview({
			body: bytes,
			contentType: "image/png",
			baseUrl: "http://lab.local/",
		});
		expect(preview?.kind).toBe("image");
		expect(preview?.contentType).toBe("image/png");
		expect(preview?.body).toBe(bytes);
	});

	it("refuses bodies that are neither html nor images", () => {
		expect(
			buildPreview({
				body: Buffer.from('{"a":1}', "latin1"),
				contentType: "application/json",
				baseUrl: "http://lab.local/",
			}),
		).toBeNull();
	});

	it("recognises images by their magic bytes when no type was recorded", () => {
		const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
		expect(looksLikeImage(png)).toBe(true);
		expect(sniffImageType(png)).toBe("image/png");
		const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
		expect(sniffImageType(jpeg)).toBe("image/jpeg");
		expect(sniffImageType(Buffer.from("<html>"))).toBeNull();
		const preview = buildPreview({
			body: png,
			contentType: null,
			baseUrl: "http://lab.local/",
		});
		expect(preview?.kind).toBe("image");
		expect(preview?.contentType).toBe("image/png");
	});
});

describe("REST /v1/flows/:id/render", () => {
	it("serves the prepared document with an inert CSP", async () => {
		const db = openDb(":memory:");
		const id = addFlow(db, {
			host: "lab.local",
			target: "/page",
			resHead:
				"HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: 40\r\n\r\n",
			resBody: "<html><head></head><body>hello</body></html>",
			resContentType: "text/html",
		});
		const a = createApiTestApp({ db });
		const res = await a.inject({
			method: "GET",
			url: `/v1/flows/${id}/render?side=res`,
		});
		expect(res.statusCode).toBe(200);
		expect(res.headers["content-type"]).toBe("text/html; charset=utf-8");
		expect(res.headers["content-security-policy"]).toContain(
			"script-src 'none'",
		);
		expect(res.headers["content-security-policy"]).toContain("sandbox");
		expect(res.headers["x-content-type-options"]).toBe("nosniff");
		expect(res.body).toContain('<base href="http://lab.local/">');
		expect(res.body).toContain("hello");
	});

	it("decodes chunked and gzip encoded bodies before previewing", async () => {
		const db = openDb(":memory:");
		const html = "<html><body>decoded</body></html>";
		const gz = gzipSync(Buffer.from(html, "latin1"));
		const chunked = Buffer.from(
			`${gz.length.toString(16)}\r\n${gz.toString("latin1")}\r\n0\r\n\r\n`,
			"latin1",
		);
		const id = addFlow(db, {
			resHead:
				"HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nTransfer-Encoding: chunked\r\nContent-Encoding: gzip\r\n\r\n",
			resBody: chunked,
			resContentType: "text/html",
		});
		const a = createApiTestApp({ db });
		const res = await a.inject({
			method: "GET",
			url: `/v1/flows/${id}/render?side=res`,
		});
		expect(res.statusCode).toBe(200);
		expect(res.body).toContain("decoded");
		const decoded = await a.inject({
			method: "GET",
			url: `/v1/flows/${id}/body?side=res&decoded=1`,
		});
		expect(decoded.statusCode).toBe(200);
		expect(decoded.rawPayload).toEqual(Buffer.from(html, "latin1"));
		const raw = await a.inject({
			method: "GET",
			url: `/v1/flows/${id}/body?side=res`,
		});
		expect(raw.statusCode).toBe(200);
		expect(raw.rawPayload).toEqual(chunked);
	});

	it("serves images as image bytes", async () => {
		const db = openDb(":memory:");
		const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d]);
		const id = addFlow(db, {
			resHead: "HTTP/1.1 200 OK\r\nContent-Type: image/png\r\n\r\n",
			resBody: png,
			resContentType: "image/png",
		});
		const a = createApiTestApp({ db });
		const res = await a.inject({
			method: "GET",
			url: `/v1/flows/${id}/render?side=res`,
		});
		expect(res.statusCode).toBe(200);
		expect(res.headers["content-type"]).toBe("image/png");
		expect(res.rawPayload).toEqual(png);
	});

	it("refuses bodies that cannot be previewed", async () => {
		const db = openDb(":memory:");
		const id = addFlow(db, {
			resBody: '{"a":1}',
			resContentType: "application/json",
		});
		const a = createApiTestApp({ db });
		const res = await a.inject({
			method: "GET",
			url: `/v1/flows/${id}/render?side=res`,
		});
		expect(res.statusCode).toBe(415);
		const missing = await a.inject({
			method: "GET",
			url: "/v1/flows/999999/render?side=res",
		});
		expect(missing.statusCode).toBe(404);
	});

	it("takes the content type from the stored head of old flows", async () => {
		// flows recorded before res_content_type existed have a null column
		const db = openDb(":memory:");
		const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
		const id = addFlow(db, {
			resHead: "HTTP/1.1 200 OK\r\nContent-Type: image/png\r\n\r\n",
			resBody: png,
			resContentType: null,
		});
		const a = createApiTestApp({ db });
		const meta = await a.inject({
			method: "GET",
			url: `/v1/flows/${id}/render?side=res&meta=1`,
		});
		expect(meta.json()).toEqual({
			renderable: true,
			kind: "image",
			contentType: "image/png",
		});
		const res = await a.inject({
			method: "GET",
			url: `/v1/flows/${id}/render?side=res`,
		});
		expect(res.statusCode).toBe(200);
		expect(res.headers["content-type"]).toBe("image/png");
	});

	it("reports metadata for the render view", async () => {
		const db = openDb(":memory:");
		const html = addFlow(db, {
			resBody: "<html><body>x</body></html>",
			resContentType: "text/html",
		});
		const json = addFlow(db, {
			resBody: '{"a":1}',
			resContentType: "application/json",
		});
		const a = createApiTestApp({ db });
		const htmlMeta = await (
			await a.inject({
				method: "GET",
				url: `/v1/flows/${html}/render?side=res&meta=1`,
			})
		).json();
		expect(htmlMeta.renderable).toBe(true);
		expect(htmlMeta.kind).toBe("html");
		const jsonMeta = await (
			await a.inject({
				method: "GET",
				url: `/v1/flows/${json}/render?side=res&meta=1`,
			})
		).json();
		expect(jsonMeta).toEqual({
			renderable: false,
			kind: null,
			contentType: null,
		});
	});
});
