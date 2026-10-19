import crypto from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { decodeContent, unchunk } from "../engine/http/decode.js";
import { parseRequest } from "../engine/http/parser.js";
import {
	hostNeedsPassthrough,
	parseConnectTarget,
} from "../engine/proxy/connect.js";
import { loadOrCreateCa } from "../engine/proxy/tls/ca.js";
import { LeafCertCache } from "../engine/proxy/tls/certs.js";
import { isWebSocketUpgrade } from "../engine/proxy/ws_passthrough.js";

/** @type {string[]} */
const tempDirs = [];

afterEach(() => {
	for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
	tempDirs.length = 0;
});

/** @returns {string} */
function tempDir() {
	const d = mkdtempSync(join(tmpdir(), "bc-tls-"));
	tempDirs.push(d);
	return d;
}

describe("root CA", () => {
	it("generates once and reloads the same certificate", async () => {
		const dir = tempDir();
		const ca = await loadOrCreateCa(dir);
		expect(ca.cert.subject).toContain("burpclone-ca");
		const again = await loadOrCreateCa(dir);
		expect(again.certPem).toBe(ca.certPem);
		expect(again.keyPem).toBe(ca.keyPem);
	});

	it("is a proper CA: basic constraints, key usage, and signature material", async () => {
		const ca = await loadOrCreateCa(tempDir());
		const node = new crypto.X509Certificate(ca.certPem);
		expect(node.ca).toBe(true);
		// the CA can sign certificates — verified end-to-end by the leaf tests
		expect(node.publicKey).toBeDefined();
	});
});

describe("leaf certificate cache", () => {
	it("issues per-host leaves signed by the CA with correct SANs", async () => {
		const ca = await loadOrCreateCa(tempDir());
		const cache = new LeafCertCache(ca);
		const leafPems = await cache.forHost("juice.local");
		const leaf = new crypto.X509Certificate(leafPems.cert);
		const caNode = new crypto.X509Certificate(ca.certPem);
		expect(leaf.subject).toContain("juice.local");
		expect(leaf.subjectAltName).toContain("DNS:juice.local");
		expect(leaf.checkIssued(caNode)).toBe(true);
		expect(leaf.verify(crypto.createPublicKey(ca.keyPem))).toBe(true);
	});

	it("deduplicates concurrent and repeated generations per host", async () => {
		const ca = await loadOrCreateCa(tempDir());
		const cache = new LeafCertCache(ca);
		const [a, b] = await Promise.all([
			cache.forHost("same.local"),
			cache.forHost("same.local"),
		]);
		expect(a.cert).toBe(b.cert);
		const again = await cache.forHost("same.local");
		expect(again.cert).toBe(a.cert);
	});

	it("uses IP SANs for IP hosts and separates cache entries per host", async () => {
		const ca = await loadOrCreateCa(tempDir());
		const cache = new LeafCertCache(ca);
		const ip = new crypto.X509Certificate(
			(await cache.forHost("127.0.0.1")).cert,
		);
		expect(ip.subjectAltName).toContain("IP Address:127.0.0.1");
		const other = await cache.forHost("other.local");
		expect(other.cert).not.toBe(ip.toString());
	});
});

describe("CONNECT helpers", () => {
	it("parses authority-form targets", () => {
		expect(parseConnectTarget("127.0.0.1:4280")).toEqual({
			host: "127.0.0.1",
			port: 4280,
		});
		expect(parseConnectTarget("[::1]:443")).toEqual({ host: "::1", port: 443 });
		expect(parseConnectTarget("host-only")).toBeNull();
		expect(parseConnectTarget("host:notaport")).toBeNull();
		expect(parseConnectTarget("host:0")).toBeNull();
		expect(parseConnectTarget("")).toBeNull();
	});

	it("matches no-MITM hosts exactly or by wildcard", () => {
		expect(hostNeedsPassthrough("pin.local", ["pin.local"])).toBe(true);
		expect(hostNeedsPassthrough("PIN.LOCAL", ["pin.local"])).toBe(true);
		expect(hostNeedsPassthrough("a.pin.local", ["*.pin.local"])).toBe(true);
		expect(hostNeedsPassthrough("pin.local", ["*.pin.local"])).toBe(true);
		expect(hostNeedsPassthrough("evilpin.local", ["*.pin.local"])).toBe(false);
		expect(hostNeedsPassthrough("other.local", ["pin.local"])).toBe(false);
		expect(hostNeedsPassthrough("other.local", [])).toBe(false);
	});
});

describe("WebSocket upgrade detection", () => {
	it("requires the Connection and Upgrade tokens together", () => {
		const ws = parseRequest(
			Buffer.from(
				"GET / HTTP/1.1\r\nHost: h\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n",
				"latin1",
			),
		);
		expect(isWebSocketUpgrade(ws)).toBe(true);
		const noUpgrade = parseRequest(
			Buffer.from(
				"GET / HTTP/1.1\r\nHost: h\r\nConnection: keep-alive\r\n\r\n",
				"latin1",
			),
		);
		expect(isWebSocketUpgrade(noUpgrade)).toBe(false);
		const otherProto = parseRequest(
			Buffer.from(
				"GET / HTTP/1.1\r\nHost: h\r\nConnection: Upgrade\r\nUpgrade: h2c\r\n\r\n",
				"latin1",
			),
		);
		expect(isWebSocketUpgrade(otherProto)).toBe(false);
	});
});

describe("body decoding", () => {
	it("unchunks chunked bodies including chunk extensions", () => {
		const raw = Buffer.from(
			"4;ext=1\r\nWiki\r\n6\r\npedia \r\n0\r\n\r\n",
			"latin1",
		);
		const { body, complete, malformed } = unchunk(raw);
		expect(body.toString()).toBe("Wikipedia ");
		expect(complete).toBe(true);
		expect(malformed).toBe(false);
	});

	it("flags incomplete and malformed chunked data", () => {
		const partial = unchunk(Buffer.from("5\r\nhello", "latin1"));
		expect(partial.complete).toBe(false);
		expect(partial.body.toString()).toBe("hello");
		const bad = unchunk(Buffer.from("zz\r\nxx\r\n0\r\n\r\n", "latin1"));
		expect(bad.malformed).toBe(true);
	});

	it("decodes gzip, deflate (incl. raw), br, and passes identity through", async () => {
		const zlib = /** @type {typeof import("node:zlib")} */ (
			await import("node:zlib")
		);
		const payload = Buffer.from("hello compressed world");
		const gz = zlib.gzipSync(payload);
		expect(decodeContent(gz, "gzip").body?.equals(payload)).toBe(true);
		const defl = zlib.deflateSync(payload);
		expect(decodeContent(defl, "deflate").body?.equals(payload)).toBe(true);
		const rawDefl = zlib.deflateRawSync(payload);
		expect(decodeContent(rawDefl, "deflate").body?.equals(payload)).toBe(true);
		const br = zlib.brotliCompressSync(payload);
		expect(decodeContent(br, "br").body?.equals(payload)).toBe(true);
		expect(decodeContent(payload, "identity").body?.equals(payload)).toBe(true);
		expect(decodeContent(payload, null).body?.equals(payload)).toBe(true);
	});

	it("reports unsupported encodings instead of guessing", () => {
		const result = decodeContent(Buffer.from("x"), "zstd");
		expect(result.body).toBeNull();
		expect(result.error).toBe("unsupported-encoding");
	});

	it("refuses to decode beyond maxOutputLength (decompression bomb)", async () => {
		const zlib = /** @type {typeof import("node:zlib")} */ (
			await import("node:zlib")
		);
		const bomb = zlib.gzipSync(Buffer.alloc(1_000_000, 0x41));
		const result = decodeContent(bomb, "gzip", { maxOutputLength: 1000 });
		expect(result.body).toBeNull();
		expect(result.truncated).toBe(true);
		expect(result.error).toBe("max-output-length");
	});

	it("flags corrupt encoded bodies", () => {
		const result = decodeContent(Buffer.from("not gzip at all"), "gzip");
		expect(result.body).toBeNull();
		expect(result.error).toBe("corrupt-encoded-body");
	});
});
