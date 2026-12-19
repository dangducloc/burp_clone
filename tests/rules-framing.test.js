// Phase 3 Stage 0.1 — chunked reframing after Match & Replace (I-15).
// Body rules operate on the dechunked payload, framing is re-encoded,
// trailers survive, extensions survive only boundary-safe, unsupported
// framing is refused `rule-framing-unsupported` before a socket opens.
import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { findChunkedEnd } from "../engine/http/parser.js";
import {
	applyRulesFraming,
	RULE_FRAMING_REFUSAL,
	splitChunked,
} from "../engine/pipeline/framing.js";
import { applyRules } from "../engine/pipeline/rules.js";
import { startProxyListener } from "../engine/proxy/listener.js";
import {
	addRule,
	addScopeRule,
	listAuditEntries,
	listConnEvents,
	listFlows,
	openDb,
} from "../engine/store/repo.js";

/** @param {string} s */
const buf = (s) => Buffer.from(s, "latin1");

/**
 * @param {Partial<import("../engine/pipeline/rules.js").MrrRule> & { regex: string, replacement: string }} partial
 * @returns {import("../engine/pipeline/rules.js").MrrRule}
 */
function rule(partial) {
	return {
		target: /** @type {"request" | "response" | "header" | "body"} */ (
			partial.target ?? "body"
		),
		regex: partial.regex,
		replacement: partial.replacement,
		order_index: partial.order_index ?? 0,
		enabled: /** @type {1} */ (1),
	};
}

/**
 * @param {string[]} bodyChunks
 * @param {string} [extraHeaders]
 */
function chunkedRequest(bodyChunks, extraHeaders = "") {
	const body = bodyChunks
		.map((c) => `${c.length.toString(16)}\r\n${c}\r\n`)
		.join("");
	return buf(
		`POST /upload HTTP/1.1\r\nHost: lab.test\r\nTransfer-Encoding: chunked\r\n${extraHeaders}\r\n${body}0\r\n\r\n`,
	);
}

describe("splitChunked", () => {
	it("splits payload, boundaries and trailers", () => {
		const raw = buf("4\r\nWiki\r\n5\r\npedia\r\n0\r\nX-Checksum: 7\r\n\r\n");
		const split = splitChunked(raw);
		expect(split.complete).toBe(true);
		expect(split.malformed).toBe(false);
		expect(split.payload.toString()).toBe("Wikipedia");
		expect(split.chunks).toEqual([
			{ size: 4, ext: null },
			{ size: 5, ext: null },
		]);
		expect(split.trailers.toString()).toBe("X-Checksum: 7\r\n\r\n");
	});

	it("keeps chunk extensions and is lenient about hex case", () => {
		const raw = buf("A;name=val\r\n0123456789\r\n0\r\n\r\n");
		const split = splitChunked(raw);
		expect(split.payload.toString()).toBe("0123456789");
		expect(split.chunks[0]?.ext).toBe("name=val");
	});

	it("flags incomplete and malformed bodies", () => {
		expect(splitChunked(buf("4\r\nWik")).complete).toBe(false);
		expect(splitChunked(buf("zz\r\nWiki\r\n0\r\n\r\n")).malformed).toBe(true);
	});
});

describe("applyRulesFraming — chunked requests", () => {
	it("re-encodes canonical chunked framing after a length-changing body rule", () => {
		const req = chunkedRequest(["Wikipedia", " rules"]);
		const rules = [
			rule({ target: "body", regex: "rules", replacement: "rox" }),
		];
		const out = applyRulesFraming(rules, "request", req);
		expect(out.refused).toBeNull();
		expect(out.fidelity).toBe("reconstructed");
		const text = out.bytes.toString("latin1");
		// the payload changed, framing re-encoded canonically (one chunk)
		expect(text).toContain("d\r\nWikipedia rox\r\n0\r\n\r\n");
		expect(
			findChunkedEnd(out.bytes.subarray(out.bytes.indexOf("\r\n\r\n") + 4)),
		).toBeGreaterThan(0);
	});

	it("keeps original chunk boundaries and extensions when the length is unchanged", () => {
		const raw = buf(
			"POST /u HTTP/1.1\r\nHost: lab.test\r\nTransfer-Encoding: chunked\r\n\r\n4;a=b\r\nabcd\r\n0\r\n\r\n",
		);
		const rules = [rule({ target: "body", regex: "b", replacement: "X" })];
		const out = applyRulesFraming(rules, "request", raw);
		expect(out.refused).toBeNull();
		expect(out.fidelity).toBe("reconstructed");
		expect(out.bytes.toString("latin1")).toContain(
			"4;a=b\r\naXcd\r\n0\r\n\r\n",
		);
	});

	it("passes a no-op rule through byte-exactly", () => {
		const req = chunkedRequest(["Wikipedia"]);
		const rules = [
			rule({ target: "body", regex: "nomatch", replacement: "x" }),
		];
		const out = applyRulesFraming(rules, "request", req);
		expect(out.bytes.equals(req)).toBe(true);
		expect(out.fidelity).toBe("raw");
		expect(out.refused).toBeNull();
	});

	it("preserves trailers across a reframing body rule", () => {
		const raw = buf(
			"POST /u HTTP/1.1\r\nHost: lab.test\r\nTransfer-Encoding: chunked\r\n\r\n4\r\nWiki\r\n0\r\nX-Sum: 9\r\n\r\n",
		);
		const rules = [
			rule({ target: "body", regex: "Wiki", replacement: "Leaks" }),
		];
		const out = applyRulesFraming(rules, "request", raw);
		expect(out.refused).toBeNull();
		const text = out.bytes.toString("latin1");
		expect(text).toContain("X-Sum: 9\r\n\r\n");
		expect(text.endsWith("0\r\nX-Sum: 9\r\n\r\n")).toBe(true);
	});

	it("refuses a whole-message rule that would rewrite chunked bytes", () => {
		const req = chunkedRequest(["Wikipedia"]);
		const rules = [
			rule({ target: "request", regex: "Wikipedia", replacement: "Leak" }),
		];
		const out = applyRulesFraming(rules, "request", req);
		expect(out.refused).toBe(RULE_FRAMING_REFUSAL);
		expect(out.bytes.equals(req)).toBe(true);
	});

	it("lets a whole-message rule pass when it does not touch the chunked message", () => {
		const req = chunkedRequest(["Wikipedia"]);
		const rules = [
			rule({ target: "request", regex: "nomatch", replacement: "x" }),
		];
		const out = applyRulesFraming(rules, "request", req);
		expect(out.refused).toBeNull();
		expect(out.bytes.equals(req)).toBe(true);
	});

	it("applies header rules to the head only, body untouched", () => {
		const req = chunkedRequest(["Wikipedia"], "X-Trace: old\r\n");
		const rules = [
			rule({ target: "header", regex: "old", replacement: "new" }),
		];
		const out = applyRulesFraming(rules, "request", req);
		expect(out.refused).toBeNull();
		expect(out.fidelity).toBe("raw");
		const text = out.bytes.toString("latin1");
		expect(text).toContain("X-Trace: new");
		expect(text).toContain("9\r\nWikipedia\r\n0\r\n\r\n");
	});

	it("refuses codings beyond chunked, chunked + Content-Length, and duplicate TE", () => {
		const body = "4\r\nWiki\r\n0\r\n\r\n";
		const gzip = buf(
			`POST /u HTTP/1.1\r\nHost: lab.test\r\nTransfer-Encoding: gzip, chunked\r\n\r\n${body}`,
		);
		const cl = buf(
			`POST /u HTTP/1.1\r\nHost: lab.test\r\nContent-Length: 9\r\nTransfer-Encoding: chunked\r\n\r\n${body}`,
		);
		const dup = buf(
			`POST /u HTTP/1.1\r\nHost: lab.test\r\nTransfer-Encoding: chunked\r\nTransfer-Encoding: chunked\r\n\r\n${body}`,
		);
		const rules = [
			rule({ target: "body", regex: "Wiki", replacement: "Leak" }),
		];
		for (const msg of [gzip, cl, dup]) {
			const out = applyRulesFraming(rules, "request", msg);
			expect(out.refused).toBe(RULE_FRAMING_REFUSAL);
			expect(out.bytes.equals(msg)).toBe(true);
		}
	});

	it("refuses to reframe a malformed chunked body", () => {
		const req = buf(
			"POST /u HTTP/1.1\r\nHost: lab.test\r\nTransfer-Encoding: chunked\r\n\r\nzz\r\nWiki\r\n0\r\n\r\n",
		);
		const rules = [
			rule({ target: "body", regex: "Wiki", replacement: "Leak" }),
		];
		const out = applyRulesFraming(rules, "request", req);
		expect(out.refused).toBe(RULE_FRAMING_REFUSAL);
	});
});

describe("applyRulesFraming — non-chunked legacy behavior", () => {
	it("still fixes Content-Length after a body change", () => {
		const req = buf(
			"POST /u HTTP/1.1\r\nHost: lab.test\r\nContent-Length: 9\r\n\r\nWikipedia",
		);
		const rules = [
			rule({ target: "body", regex: "Wiki", replacement: "Leaks" }),
		];
		const out = applyRulesFraming(rules, "request", req);
		expect(out.refused).toBeNull();
		expect(out.bytes.toString("latin1")).toContain("Content-Length: 10");
		expect(out.bytes.toString("latin1")).toContain("Leakspedia");
	});

	it("matches the legacy applyRules output byte-for-byte when not chunked", () => {
		const req = buf(
			"POST /u HTTP/1.1\r\nHost: lab.test\r\nContent-Length: 9\r\nX-A: 1\r\n\r\nWikipedia",
		);
		const rules = [
			rule({ target: "header", regex: "1", replacement: "2" }),
			rule({ target: "body", regex: "pe", replacement: "3" }),
		];
		expect(
			applyRulesFraming(rules, "request", req).bytes.equals(
				applyRules(rules, "request", req),
			),
		).toBe(true);
	});
});

describe("applyRulesFraming — HTTP/2", () => {
	it("applies body rules to DATA payload bytes (no chunked framing emitted)", () => {
		const msg = buf("POST /u HTTP/2\r\nHost: lab.test\r\n\r\nWikipedia");
		const rules = [
			rule({ target: "body", regex: "Wiki", replacement: "Leak" }),
		];
		const out = applyRulesFraming(rules, "request", msg, { transport: "h2" });
		expect(out.refused).toBeNull();
		expect(out.bytes.toString("latin1")).toContain("Leak");
	});

	it("refuses a rule that would introduce chunked framing on h2", () => {
		const msg = buf("POST /u HTTP/2\r\nHost: lab.test\r\n\r\nWikipedia");
		const rules = [
			rule({
				target: "header",
				regex: "Host: lab.test",
				replacement: "Host: lab.test\r\nTransfer-Encoding: chunked",
			}),
		];
		const out = applyRulesFraming(rules, "request", msg, { transport: "h2" });
		expect(out.refused).toBe(RULE_FRAMING_REFUSAL);
	});
});

describe("proxy integration — chunked reframing (I-15)", () => {
	/** @type {Array<() => Promise<void>>} */
	const cleanups = [];

	afterEach(async () => {
		for (const c of cleanups.reverse()) await c();
		cleanups.length = 0;
	});

	/**
	 * @param {(sock: net.Socket) => void} onConnection
	 * @returns {Promise<number>}
	 */
	async function listenServer(onConnection) {
		const server = net.createServer(onConnection);
		/** @type {Set<net.Socket>} */
		const sockets = new Set();
		server.on("connection", (sock) => {
			sockets.add(sock);
			sock.on("close", () => sockets.delete(sock));
		});
		await new Promise((resolve) =>
			server.listen(0, "127.0.0.1", () => resolve(undefined)),
		);
		const address = server.address();
		const port =
			typeof address === "object" && address !== null ? address.port : 0;
		cleanups.push(async () => {
			for (const s of sockets) s.destroy();
			await new Promise((resolve) => server.close(() => resolve(undefined)));
		});
		return port;
	}

	/**
	 * @param {import("better-sqlite3").Database} db
	 * @returns {Promise<number>}
	 */
	async function startProxy(db) {
		const proxy = await startProxyListener({ port: 0, db });
		cleanups.push(proxy.close);
		return proxy.port;
	}

	/** @param {number} port @param {Buffer} raw @returns {Promise<Buffer>} */
	function sendThroughProxy(port, raw) {
		return new Promise((resolve, reject) => {
			const sock = net.connect(port, "127.0.0.1");
			sock.on("connect", () => sock.write(raw));
			/** @type {Buffer[]} */
			const chunks = [];
			sock.on("data", (d) => chunks.push(/** @type {Buffer} */ (d)));
			sock.on("error", reject);
			sock.on("close", () => resolve(Buffer.concat(chunks)));
		});
	}

	/**
	 * @param {import("better-sqlite3").Database} db
	 */
	function setup(db) {
		addScopeRule(db, { kind: "include", hostRegex: "127\\.0\\.0\\.1" });
	}

	it("refuses an unsupported whole-message rule on a chunked request: 502, no socket, flow error + audit", async () => {
		/** @type {Buffer[]} */
		const originSeen = [];
		const originPort = await listenServer((sock) => {
			sock.on("data", (d) => originSeen.push(/** @type {Buffer} */ (d)));
		});
		const db = openDb(":memory:");
		setup(db);
		addRule(db, {
			target: "request",
			regex: "Wikipedia",
			replacement: "Leak",
			orderIndex: 1,
			enabled: true,
		});
		const proxyPort = await startProxy(db);
		const clientGot = await sendThroughProxy(
			proxyPort,
			buf(
				`POST /u HTTP/1.1\r\nHost: 127.0.0.1:${originPort}\r\nConnection: close\r\nTransfer-Encoding: chunked\r\n\r\n9\r\nWikipedia\r\n0\r\n\r\n`,
			),
		);
		await waitForProxySettle(db);
		expect(clientGot.toString("latin1")).toContain("502 Bad Gateway");
		expect(originSeen).toHaveLength(0);
		const flows = listFlows(db);
		expect(flows).toHaveLength(1);
		expect(flows[0]?.state).toBe("error");
		expect(flows[0]?.error).toBe(RULE_FRAMING_REFUSAL);
		// raw stored bytes stay original
		expect(flows[0]?.req_body?.toString("latin1")).toBe(
			"9\r\nWikipedia\r\n0\r\n\r\n",
		);
		const audit = listAuditEntries(db);
		expect(audit.some((a) => a.action === "rule-framing-refused")).toBe(true);
		const events = listConnEvents(db);
		expect(events.some((e) => e.kind === "rule_framing_refusal")).toBe(true);
	});

	it("forwards a reframed chunked request when a body rule changes the payload", async () => {
		/** @type {Buffer[]} */
		const originSeen = [];
		const originPort = await listenServer((sock) => {
			sock.on("data", (d) => {
				originSeen.push(/** @type {Buffer} */ (d));
				sock.write(
					Buffer.from(
						"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok",
						"latin1",
					),
				);
			});
		});
		const db = openDb(":memory:");
		setup(db);
		addRule(db, {
			target: "body",
			regex: "rules",
			replacement: "rox",
			orderIndex: 1,
			enabled: true,
		});
		const proxyPort = await startProxy(db);
		const clientGot = await sendThroughProxy(
			proxyPort,
			buf(
				`POST /u HTTP/1.1\r\nHost: 127.0.0.1:${originPort}\r\nConnection: close\r\nTransfer-Encoding: chunked\r\n\r\n9\r\nWikipedia\r\n6\r\n rules\r\n0\r\n\r\n`,
			),
		);
		await waitForProxySettle(db);
		expect(clientGot.toString("latin1")).toContain("200 OK");
		const wire = Buffer.concat(originSeen).toString("latin1");
		// canonical re-encode: one chunk, payload rewritten
		expect(wire).toContain("d\r\nWikipedia rox\r\n0\r\n\r\n");
		const flows = listFlows(db);
		expect(flows).toHaveLength(1);
		expect(flows[0]?.state).toBe("complete");
		// the wire diverged from the stored raw record — labeled reconstructed
		expect(flows[0]?.fidelity).toBe("reconstructed");
		expect(flows[0]?.req_body?.toString("latin1")).toBe(
			"9\r\nWikipedia\r\n6\r\n rules\r\n0\r\n\r\n",
		);
	});
});

/**
 * The proxy finishes flows through the batch writer — poll until the flow
 * leaves `pending` (or fails the caller's assertions on timeout).
 * @param {import("better-sqlite3").Database} db
 * @param {number} [ms]
 * @returns {Promise<void>}
 */
async function waitForProxySettle(db, ms = 3000) {
	const start = Date.now();
	for (;;) {
		const flows = listFlows(db);
		if (flows.length > 0 && flows.every((f) => f.state !== "pending")) return;
		if (Date.now() - start > ms) return;
		await new Promise((r) => setTimeout(r, 10));
	}
}
