// HTTP/2 stage 2 verification (post-MVP backlog, re-runnable).
//
// Spins up the proxy with an in-process h2 origin and walks the three
// stage-2 features end to end (ADR-19):
//
//   1. Match & Replace rewrites the reconstructed h2 request the origin
//      sees, and the response the browser sees — while the flow record
//      keeps the original bytes
//   2. Intercept holds the request (meta says http: h2), edited bytes fly,
//      a drop RSTs the client stream and marks the flow aborted
//   3. the upstream h2 session is pooled: many requests, one handshake —
//      and the pool reconnects after the origin GOAWAYs
//   4. trailers: both blocks recorded (migration 015), response trailers
//      forwarded to the client, request trailers forwarded to the origin
//
// Usage: node docs/demos/h2-stage2-verify.mjs

import { mkdtempSync } from "node:fs";
import http2 from "node:http2";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";
import { InterceptQueue } from "../../engine/pipeline/intercept.js";
import { startProxyListener } from "../../engine/proxy/listener.js";
import { loadOrCreateCa } from "../../engine/proxy/tls/ca.js";
import { LeafCertCache } from "../../engine/proxy/tls/certs.js";
import {
	addRule,
	addScopeRule,
	listFlows,
	listFlowTrailers,
	openDb,
} from "../../engine/store/repo.js";

/** @type {Array<[string, boolean, string]>} */
const results = [];
let pass = true;

/**
 * @param {string} name
 * @param {boolean} ok
 * @param {string} detail
 */
function check(name, ok, detail) {
	if (!ok) pass = false;
	results.push([name, ok, detail]);
}

/** @param {() => boolean} predicate @param {number} [ms] */
async function waitFor(predicate, ms = 5000) {
	const start = Date.now();
	while (!predicate()) {
		if (Date.now() - start > ms) throw new Error("waitFor timeout");
		await new Promise((r) => setTimeout(r, 25));
	}
}

const dir = mkdtempSync(join(tmpdir(), "bc-h2s2-demo-"));
const ca = await loadOrCreateCa(dir);
const leaves = new LeafCertCache(ca);
const leaf = await leaves.forHost("localhost");
const db = openDb(":memory:");

// --- the lab origin: echoes what it saw, sends trailers, counts sessions ---
let originSessions = 0;
/** @type {import("node:http2").ServerHttp2Session | null} */
let lastServerSession = null;
/** @type {Record<string, unknown> | null} */
let originSawTrailers = null;
const origin = http2.createSecureServer({ cert: leaf.cert, key: leaf.key });
origin.on("session", (s) => {
	originSessions += 1;
	lastServerSession = s;
});
origin.on("stream", (stream, headers) => {
	const answer = /** @type {import("node:http2").ServerHttp2Stream} */ (stream);
	answer.on("trailers", (t) => {
		originSawTrailers = { ...t };
	});
	answer.on("wantTrailers", () => {
		answer.sendTrailers({ "x-origin-checksum": "deadbeef" });
	});
	answer.respond(
		{ ":status": 200, "content-type": "text/plain" },
		{ waitForTrailers: true },
	);
	answer.end(
		`origin saw ${String(headers[":path"])} with x-probe=${String(headers["x-probe"] ?? "nothing")}`,
	);
});
await new Promise((r) => origin.listen(0, "127.0.0.1", () => r(undefined)));
const originPort = /** @type {import("node:net").AddressInfo} */ (
	origin.address()
).port;

// --- the proxy with rules + intercept on ---
addScopeRule(db, { kind: "include", hostRegex: ".*" });
addRule(db, {
	target: "header",
	regex: "x-probe: .*",
	replacement: "x-probe: rule-rewritten",
});
addRule(db, {
	target: "body",
	regex: "origin saw",
	replacement: "RESPONSE RULE saw",
});
const intercept = new InterceptQueue();
const proxy = await startProxyListener({ port: 0, db, ca, intercept });
console.log(`proxy on ${proxy.port}, origin on ${originPort}\n`);

// --- the browser path: CONNECT, TLS with ALPN h2, one client session ---
const socket = net.connect(proxy.port, "127.0.0.1");
await new Promise((r) => socket.once("connect", r));
socket.write(
	`CONNECT localhost:${originPort} HTTP/1.1\r\nHost: localhost:${originPort}\r\n\r\n`,
);
await new Promise((resolve) => {
	/** @param {Buffer} chunk */
	const onData = (chunk) => {
		if (chunk.toString("latin1").includes("200 Connection Established")) {
			socket.off("data", onData);
			resolve(undefined);
		}
	};
	socket.on("data", onData);
});
const secure = tls.connect({
	socket,
	servername: "localhost",
	ALPNProtocols: ["h2"],
	ca: [ca.certPem],
	checkServerIdentity: () => undefined,
});
await new Promise((r, j) => {
	secure.once("secureConnect", r);
	secure.once("error", j);
});
const client = http2.connect(`https://localhost:${originPort}`, {
	createConnection: () => secure,
});
await new Promise((r, j) => {
	client.once("connect", r);
	client.once("error", j);
});

/**
 * @param {string} path
 * @param {{ interceptOff?: boolean }} [opts]
 */
async function request(path, opts = {}) {
	const wasEnabled = intercept.enabled;
	if (opts.interceptOff) intercept.setEnabled(false);
	const req = client.request({
		":method": "GET",
		":path": path,
		"x-probe": "original",
	});
	/** @type {Record<string, unknown>} */
	let resHeaders = {};
	let body = "";
	req.on("response", (h) => {
		resHeaders = h;
	});
	req.on("data", (c) => {
		body += String(c);
	});
	await new Promise((r, j) => {
		req.once("close", r);
		req.once("error", j);
	});
	if (opts.interceptOff) intercept.setEnabled(wasEnabled);
	return { status: Number(resHeaders[":status"] ?? 0), body };
}

// 1. M&R on h2 traffic
{
	intercept.setEnabled(false);
	const res = await request("/rules");
	await waitFor(() => listFlows(db).some((f) => f.target === "/rules"));
	const flow = listFlows(db).find((f) => f.target === "/rules");
	const head = flow?.req_head.toString("latin1") ?? "";
	check(
		"M&R rewrites the h2 request the origin sees",
		res.body.includes("RESPONSE RULE saw /rules with x-probe=rule-rewritten"),
		res.body,
	);
	check(
		"the flow record keeps the original bytes (ADR-2)",
		head.includes("x-probe: original"),
		head.split("\r\n").find((l) => l.startsWith("x-probe")) ?? "?",
	);
}

// 2. Intercept on h2: hold, edit, drop
{
	intercept.setEnabled(true);
	const pending = request("/held");
	await waitFor(() => intercept.list().length === 1);
	const held = intercept.list()[0];
	const raw = intercept.get(held?.id ?? 0)?.raw ?? Buffer.alloc(0);
	check(
		"intercept holds the h2 request, meta says http=h2",
		held?.meta.http === "h2" &&
			raw.toString("latin1").startsWith("GET /held HTTP/2\r\n"),
		`kind=${held?.kind} http=${String(held?.meta.http)} bytes=${raw.length}`,
	);
	intercept.forward(
		held?.id ?? 0,
		Buffer.from(raw.toString("latin1").replace("/held", "/edited"), "latin1"),
	);
	// the response is held too — forward it unchanged, like a reviewer would
	await waitFor(() => intercept.list().some((i) => i.kind === "response"));
	const resHold = intercept.list().find((i) => i.kind === "response");
	intercept.forward(resHold?.id ?? 0);
	const res = await pending;
	await waitFor(() => intercept.list().length === 0);
	check(
		"forwarded edited bytes reach the origin",
		res.body.includes("/edited with x-probe=rule-rewritten"),
		res.body,
	);

	// drop the next one
	const second = request("/dropped");
	await waitFor(() => intercept.list().some((i) => i.kind === "request"));
	const dropHold = intercept.list().find((i) => i.kind === "request");
	intercept.drop(dropHold?.id ?? 0);
	const res2 = await second;
	await waitFor(() => {
		const row = listFlows(db).find((f) => f.target === "/dropped");
		return row?.state === "aborted" && row.error === "dropped-in-intercept";
	});
	const dropped = listFlows(db).find((f) => f.target === "/dropped");
	check(
		"a dropped request RSTs the stream and is recorded aborted",
		res2.status === 0 &&
			dropped?.state === "aborted" &&
			dropped?.error === "dropped-in-intercept",
		`status=${res2.status} state=${dropped?.state} error=${dropped?.error}`,
	);
	intercept.setEnabled(false);
}

// 3. Session pooling: three requests through one handshake, then GOAWAY
{
	const before = originSessions;
	await request("/pool-1", { interceptOff: true });
	await request("/pool-2", { interceptOff: true });
	await request("/pool-3", { interceptOff: true });
	await waitFor(() =>
		["/pool-1", "/pool-2", "/pool-3"].every((t) =>
			listFlows(db).some((f) => f.target === t),
		),
	);
	check(
		"three requests reuse the pooled session (no new handshake)",
		originSessions - before === 0,
		`new sessions for 3 requests: ${originSessions - before}`,
	);
	lastServerSession?.close(); // GOAWAY
	const after = originSessions;
	await request("/after-goaway", { interceptOff: true });
	check(
		"the pool reconnects after a GOAWAY",
		originSessions - after === 1,
		`new sessions after GOAWAY: ${originSessions - after}`,
	);
}

// 4. Trailers: recorded both ways, forwarded both ways
{
	const req = client.request(
		{
			":method": "POST",
			":path": "/trailered",
			"x-probe": "original",
		},
		{ waitForTrailers: true },
	);
	/** @type {Record<string, unknown>} */
	let clientTrailers = {};
	req.on("trailers", (t) => {
		clientTrailers = { ...t };
	});
	req.once("wantTrailers", () => {
		req.sendTrailers({ "x-client-checksum": "cafebabe" });
	});
	req.write("a body so the trailer window opens");
	req.end();
	req.resume();
	await new Promise((r, j) => {
		req.once("close", r);
		req.once("error", j);
	});
	await waitFor(() => listFlows(db).some((f) => f.target === "/trailered"));
	const flowId = listFlows(db).find((f) => f.target === "/trailered")?.id ?? 0;
	await waitFor(() => listFlowTrailers(db, flowId).length >= 2);
	const rows = listFlowTrailers(db, flowId);
	check(
		"response trailers are forwarded to the client",
		clientTrailers["x-origin-checksum"] === "deadbeef",
		JSON.stringify(clientTrailers),
	);
	check(
		"request trailers are forwarded to the origin",
		originSawTrailers?.["x-client-checksum"] === "cafebabe",
		JSON.stringify(originSawTrailers),
	);
	check(
		"both trailer blocks are recorded (migration 015)",
		rows.some(
			(r) => r.direction === "request" && r.name === "x-client-checksum",
		) &&
			rows.some(
				(r) => r.direction === "response" && r.name === "x-origin-checksum",
			),
		`${rows.length} rows: ${rows.map((r) => `${r.direction}:${r.name}`).join(", ")}`,
	);
}

client.close();
origin.close();
proxy.close();

for (const [name, ok, detail] of results) {
	console.log(`${ok ? "PASS" : "FAIL"}  ${name}\n      ${detail}`);
}
console.log(
	`\n${results.filter((r) => r[1]).length}/${results.length} checks pass`,
);
process.exit(pass ? 0 : 1);
