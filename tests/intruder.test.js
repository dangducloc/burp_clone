import { mkdtempSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AbortedError } from "../engine/pipeline/sender.js";
import { addScopeRule, listFlows, openDb } from "../engine/store/repo.js";
import {
	IntruderManager,
	planRequests,
} from "../engine/tools/intruder/manager.js";
import {
	applyProcessors,
	expandSource,
} from "../engine/tools/intruder/payloads.js";
import {
	parseTemplate,
	renderTemplate,
} from "../engine/tools/intruder/template.js";
import { createApiTestApp } from "./helpers/api.js";

/** @type {Array<() => Promise<void>>} */
const cleanups = [];
afterEach(async () => {
	for (const c of cleanups.reverse()) await c();
	cleanups.length = 0;
});

/** @type {Set<import("node:net").Socket>} */
const openSockets = new Set();

/**
 * Waits until the origin has closed every socket it accepted. The server
 * side learns about the close a tick after the client destroyed its end,
 * so the count drains asynchronously.
 * @returns {Promise<void>}
 */
async function waitForNoOpenSockets() {
	for (let i = 0; i < 100 && openSockets.size > 0; i++) {
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	expect(openSockets.size).toBe(0);
}

/**
 * A tiny origin: answers every request with a fixed response, and records
 * the request bytes it saw. Open sockets are tracked so a leak test can
 * assert that every connection was closed again.
 * @param {(seen: string, res: (head: string) => void) => void} onSeen
 * @returns {Promise<number>} port
 */
async function origin(onSeen) {
	const server = net.createServer((sock) => {
		openSockets.add(sock);
		sock.on("close", () => openSockets.delete(sock));
		/** @type {Buffer[]} */
		const seenChunks = [];
		sock.on("data", (d) => {
			seenChunks.push(/** @type {Buffer} */ (d));
			const seen = Buffer.concat(seenChunks).toString("latin1");
			if (seen.includes("\r\n\r\n")) {
				onSeen?.(seen, (head) => {
					sock.write(Buffer.from(head, "latin1"));
				});
			}
		});
	});
	await new Promise((resolve) =>
		server.listen(0, "127.0.0.1", () => resolve(undefined)),
	);
	cleanups.push(
		() => new Promise((resolve) => server.close(() => resolve(undefined))),
	);
	return /** @type {import("node:net").AddressInfo} */ (server.address()).port;
}

/** @param {import("better-sqlite3").Database} db */
function scopeAll(db) {
	addScopeRule(db, { kind: "include", hostRegex: ".*" });
}

/**
 * @param {number} port
 * @param {string} [body]
 * @returns {Buffer}
 */
function templateFor(port, body = "user=admin&pass=§secret§") {
	return Buffer.from(
		`POST /login HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/x-www-form-urlencoded\r\nContent-Length: ${Buffer.byteLength(body, "latin1")}\r\n\r\n${body}`,
		"latin1",
	);
}

describe("intruder templates (M9)", () => {
	it("parses §-marked positions and renders payloads byte-exactly", () => {
		const raw = Buffer.from(
			"POST /x HTTP/1.1\r\nHost: h\r\n\r\nuser=§admin§&pass=§pw§",
			"latin1",
		);
		const parsed = parseTemplate(raw);
		expect(parsed.positions).toHaveLength(2);
		expect(parsed.positions[0]?.text).toBe("admin");
		expect(parsed.positions[1]?.text).toBe("pw");

		const rendered = renderTemplate(parsed, ["root", "hunter2"]);
		expect(rendered.toString("latin1")).toBe(
			"POST /x HTTP/1.1\r\nHost: h\r\nContent-Length: 22\r\n\r\nuser=root&pass=hunter2",
		);
	});

	it("keeps the literal text of positions that are not attacked", () => {
		const raw = Buffer.from(
			"POST /x HTTP/1.1\r\nHost: h\r\n\r\na=§one§&b=§two§",
			"latin1",
		);
		const parsed = parseTemplate(raw);
		const rendered = renderTemplate(parsed, ["X", undefined]);
		expect(rendered.toString("latin1")).toBe(
			"POST /x HTTP/1.1\r\nHost: h\r\nContent-Length: 9\r\n\r\na=X&b=two",
		);
	});

	it("recomputes Content-Length when a payload changes the body length", () => {
		const raw = Buffer.from(
			"POST /x HTTP/1.1\r\nHost: h\r\nContent-Length: 9\r\n\r\npass=§pw§",
			"latin1",
		);
		const parsed = parseTemplate(raw);
		const rendered = renderTemplate(parsed, ["hunter2"]);
		expect(rendered.toString("latin1")).toBe(
			"POST /x HTTP/1.1\r\nHost: h\r\nContent-Length: 12\r\n\r\npass=hunter2",
		);
	});

	it("rejects an unbalanced marker count", () => {
		expect(() => parseTemplate(Buffer.from("a=§one", "latin1"))).toThrow(
			/unbalanced/,
		);
	});

	it("round-trips a template with no positions unchanged", () => {
		const raw = Buffer.from("GET / HTTP/1.1\r\nHost: h\r\n\r\n", "latin1");
		const parsed = parseTemplate(raw);
		expect(parsed.positions).toHaveLength(0);
		expect(renderTemplate(parsed, [])).toEqual(raw);
	});
});

describe("intruder payloads (M9)", () => {
	it("expands manual, range and file sources", () => {
		expect(
			expandSource({ type: "manual", values: ["a", "b"] }, { payloadDir: "." }),
		).toEqual(["a", "b"]);
		expect(
			expandSource({ type: "range", from: 1, to: 4 }, { payloadDir: "." }),
		).toEqual(["1", "2", "3", "4"]);
		expect(
			expandSource(
				{ type: "range", from: 1, to: 7, step: 3 },
				{ payloadDir: "." },
			),
		).toEqual(["1", "4", "7"]);

		const dir = mkdtempSync(join(tmpdir(), "bc-payloads-"));
		writeFileSync(join(dir, "users.txt"), "alice\r\nbob\n\ncarol\n");
		expect(
			expandSource({ type: "file", path: "users.txt" }, { payloadDir: dir }),
		).toEqual(["alice", "bob", "carol"]);
	});

	it("refuses a payload file that escapes the payload directory", () => {
		expect(() =>
			expandSource(
				{ type: "file", path: "../../etc/passwd" },
				{
					payloadDir: join(tmpdir(), "bc-payloads"),
				},
			),
		).toThrow(/escapes the payload directory/);
		expect(() =>
			expandSource(
				{ type: "file", path: "/etc/passwd" },
				{
					payloadDir: join(tmpdir(), "bc-payloads"),
				},
			),
		).toThrow(/must be relative/);
	});

	it("applies prefix, suffix, encode and hash in a fixed order", () => {
		expect(applyProcessors("x", { prefix: "a", suffix: "b" })).toBe("axb");
		expect(applyProcessors("a b", { encode: "url" })).toBe("a%20b");
		expect(applyProcessors("ab", { encode: "hex" })).toBe("6162");
		expect(applyProcessors("ab", { encode: "base64" })).toBe("YWI=");
		expect(
			applyProcessors("x", { prefix: "a", suffix: "b", encode: "hex" }),
		).toBe("617862");
		expect(applyProcessors("abc", { hash: "md5" })).toBe(
			"900150983cd24fb0d6963f7d28e17f72",
		);
		expect(applyProcessors("abc", { hash: "sha256" })).toBe(
			"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
		);
	});
});

describe("intruder request planning (M9)", () => {
	it("sniper attacks one position at a time", () => {
		const planned = planRequests("sniper", [["a", "b"]], 2);
		expect(planned).toHaveLength(4);
		expect(planned[0]?.position).toBe(0);
		expect(planned[0]?.values).toEqual(["a", undefined]);
		expect(planned[2]?.position).toBe(1);
		expect(planned[2]?.values).toEqual([undefined, "a"]);
	});

	it("sniper leaves the positions it is not attacking at their literal text", () => {
		const raw = Buffer.from(
			"POST /login HTTP/1.1\r\nHost: lab\r\n\r\nuser=§admin§&pass=§secret§",
			"latin1",
		);
		const parsed = parseTemplate(raw);
		const planned = planRequests("sniper", [["x"]], 2);
		const first = renderTemplate(parsed, planned[0]?.values ?? []);
		expect(first.toString("latin1")).toBe(
			"POST /login HTTP/1.1\r\nHost: lab\r\nContent-Length: 18\r\n\r\nuser=x&pass=secret",
		);
		const second = renderTemplate(parsed, planned[1]?.values ?? []);
		expect(second.toString("latin1")).toBe(
			"POST /login HTTP/1.1\r\nHost: lab\r\nContent-Length: 17\r\n\r\nuser=admin&pass=x",
		);
	});

	it("pitchfork zips one set per position", () => {
		const planned = planRequests(
			"pitchfork",
			[
				["u1", "u2"],
				["p1", "p2"],
			],
			2,
		);
		expect(planned).toHaveLength(2);
		expect(planned[0]?.values).toEqual(["u1", "p1"]);
		expect(planned[1]?.values).toEqual(["u2", "p2"]);
	});

	it("pitchfork cycles the shorter set so one username tries every password", () => {
		const planned = planRequests(
			"pitchfork",
			[["admin"], ["p1", "p2", "p3"]],
			2,
		);
		expect(planned).toHaveLength(3);
		expect(planned[0]?.values).toEqual(["admin", "p1"]);
		expect(planned[1]?.values).toEqual(["admin", "p2"]);
		expect(planned[2]?.values).toEqual(["admin", "p3"]);
	});

	it("cluster bomb fires every combination with the last position fastest", () => {
		const planned = planRequests(
			"clusterbomb",
			[
				["u1", "u2", "u3"],
				["p1", "p2"],
			],
			2,
		);
		expect(planned).toHaveLength(6);
		expect(planned.map((p) => p.values)).toEqual([
			["u1", "p1"],
			["u1", "p2"],
			["u2", "p1"],
			["u2", "p2"],
			["u3", "p1"],
			["u3", "p2"],
		]);
		expect(planned[0]?.label).toBe("u1 | p1");
		// every request touches all positions, like pitchfork's multi-set case
		expect(planned.every((p) => p.position === -1)).toBe(true);
	});

	it("cluster bomb keeps a position without a set at its literal text", () => {
		const planned = planRequests("clusterbomb", [["a", "b"]], 2);
		expect(planned).toHaveLength(2);
		expect(planned[0]?.values).toEqual(["a", undefined]);
		expect(planned[1]?.values).toEqual(["b", undefined]);
	});

	it("cluster bomb fires nothing when a position's set is empty", () => {
		expect(planRequests("clusterbomb", [["a"], []], 2)).toEqual([]);
	});
});

describe("intruder manager (M9)", () => {
	it("runs a job, records results and stores the flows", async () => {
		/** @type {string[]} */
		const seen = [];
		const port = await origin((s, res) => {
			seen.push(s);
			res("HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nhello");
		});
		const db = openDb(":memory:");
		scopeAll(db);
		const manager = new IntruderManager({ db, payloadDir: tmpdir() });

		const jobId = manager.start({
			raw: templateFor(port),
			mode: "sniper",
			payload_sets: [{ type: "manual", values: ["one", "two"] }],
			config: { scheme: "http" },
		});
		await manager.wait(jobId);

		const job = manager.getJob(jobId);
		expect(job?.state).toBe("done");
		expect(job?.completed).toBe(2);
		expect(job?.positions).toBe(1);

		const results = manager.listResults(jobId);
		expect(results).toHaveLength(2);
		expect(results.map((r) => r.payload)).toEqual(["one", "two"]);
		expect(results[0]?.status).toBe(200);
		expect(results[0]?.res_len).toBe(5);
		expect(results[0]?.flow_id).not.toBeNull();

		// the payloads really reached the origin
		expect(seen.some((s) => s.includes("pass=one"))).toBe(true);
		expect(seen.some((s) => s.includes("pass=two"))).toBe(true);

		// every attempt is a flow with source = intruder
		const flows = listFlows(db, { source: "intruder" });
		expect(flows.length).toBe(3); // baseline + 2 payloads
		expect(flows.every((f) => f.state === "complete")).toBe(true);
	});

	it("runs a cluster bomb over two positions and records every combination", async () => {
		/** @type {string[]} */
		const seen = [];
		const port = await origin((s, res) => {
			seen.push(s);
			res("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
		});
		const db = openDb(":memory:");
		scopeAll(db);
		const manager = new IntruderManager({ db, payloadDir: tmpdir() });

		const body = "user=§u1§&pass=§p1§";
		const raw = Buffer.from(
			`POST /login HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/x-www-form-urlencoded\r\nContent-Length: ${Buffer.byteLength(body, "latin1")}\r\n\r\n${body}`,
			"latin1",
		);
		const jobId = manager.start({
			raw,
			mode: "clusterbomb",
			payload_sets: [
				{ type: "manual", values: ["u1", "u2"] },
				{ type: "manual", values: ["p1", "p2", "p3"] },
			],
			config: { scheme: "http" },
		});
		await manager.wait(jobId);

		const job = manager.getJob(jobId);
		expect(job?.state).toBe("done");
		expect(job?.mode).toBe("clusterbomb");
		expect(job?.total).toBe(6);
		expect(job?.completed).toBe(6);

		const results = manager.listResults(jobId);
		expect(results.map((r) => r.payload)).toEqual([
			"u1 | p1",
			"u1 | p2",
			"u1 | p3",
			"u2 | p1",
			"u2 | p2",
			"u2 | p3",
		]);
		// the combinations really reached the origin, last position fastest
		expect(seen.some((s) => s.includes("user=u1&pass=p1"))).toBe(true);
		expect(seen.some((s) => s.includes("user=u2&pass=p3"))).toBe(true);
		const combos = seen
			.map((s) =>
				s
					.match(/user=(u\d)&pass=(p\d)/)
					?.slice(1)
					.join("|"),
			)
			.filter((c) => c !== undefined);
		expect(combos).toEqual([
			"u1|p1", // baseline (literal text)
			"u1|p1",
			"u1|p2",
			"u1|p3",
			"u2|p1",
			"u2|p2",
			"u2|p3",
		]);
	});

	it("marks a match when the grep pattern hits", async () => {
		const port = await origin((_s, res) => {
			res("HTTP/1.1 200 OK\r\nContent-Length: 8\r\n\r\nWelcome!");
		});
		const db = openDb(":memory:");
		scopeAll(db);
		const manager = new IntruderManager({ db, payloadDir: tmpdir() });

		const jobId = manager.start({
			raw: templateFor(port),
			mode: "sniper",
			payload_sets: [{ type: "manual", values: ["root", "guest"] }],
			match_pattern: "Welcome",
			config: { scheme: "http" },
		});
		await manager.wait(jobId);

		const results = manager.listResults(jobId);
		// the baseline response matched too, but it is not a result row
		expect(results.some((r) => r.matched === 1)).toBe(true);
		expect(results.find((r) => r.matched === 1)?.payload).toBe("root");
	});

	it("matches the response head as well as the body", async () => {
		const port = await origin((_s, res) => {
			// a login form that signals success in a header, with an empty body
			res(
				"HTTP/1.1 302 Found\r\nLocation: /index.php\r\nContent-Length: 0\r\n\r\n",
			);
		});
		const db = openDb(":memory:");
		scopeAll(db);
		const manager = new IntruderManager({ db, payloadDir: tmpdir() });

		const jobId = manager.start({
			raw: templateFor(port),
			mode: "sniper",
			payload_sets: [{ type: "manual", values: ["x"] }],
			match_pattern: "Location: /index\\.php",
			config: { scheme: "http" },
		});
		await manager.wait(jobId);

		const results = manager.listResults(jobId);
		expect(results[0]?.matched).toBe(1);
	});

	it("extracts the first capture group of the match", async () => {
		const port = await origin((_s, res) => {
			res("HTTP/1.1 200 OK\r\nContent-Length: 7\r\n\r\nuid=42\n");
		});
		const db = openDb(":memory:");
		scopeAll(db);
		const manager = new IntruderManager({ db, payloadDir: tmpdir() });

		const jobId = manager.start({
			raw: templateFor(port),
			mode: "sniper",
			payload_sets: [{ type: "manual", values: ["x"] }],
			match_pattern: "uid=(\\d+)",
			config: { scheme: "http" },
		});
		await manager.wait(jobId);

		const results = manager.listResults(jobId);
		expect(results[0]?.extracted).toBe("42");
	});

	it("refuses an out-of-scope target before sending anything", async () => {
		let originSawAnything = false;
		const port = await origin(() => {
			originSawAnything = true;
		});
		const db = openDb(":memory:"); // no scope rule
		const manager = new IntruderManager({ db, payloadDir: tmpdir() });

		expect(() =>
			manager.start({
				raw: templateFor(port),
				mode: "sniper",
				payload_sets: [{ type: "manual", values: ["x"] }],
				config: { scheme: "http" },
			}),
		).toThrow(/out of scope/);
		expect(originSawAnything).toBe(false);
		expect(listFlows(db)).toHaveLength(0);
	});

	it("cancels a running job in well under a second", async () => {
		const port = await origin((_s, res) => {
			res("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
		});
		const db = openDb(":memory:");
		scopeAll(db);
		const manager = new IntruderManager({ db, payloadDir: tmpdir() });

		const jobId = manager.start({
			raw: templateFor(port),
			mode: "sniper",
			payload_sets: [{ type: "range", from: 1, to: 5000 }],
			config: { scheme: "http", concurrency: 2, delay_ms: 50 },
		});
		const started = Date.now();
		expect(manager.cancel(jobId)).toBe(true);
		await manager.wait(jobId);
		const elapsed = Date.now() - started;

		expect(elapsed).toBeLessThan(1000);
		const job = manager.getJob(jobId);
		expect(job?.state).toBe("cancelled");
		expect(job?.completed).toBeLessThan(5000);
	});

	it("cancels immediately even with a long per-request delay", async () => {
		const port = await origin((_s, res) => {
			res("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
		});
		const db = openDb(":memory:");
		scopeAll(db);
		const manager = new IntruderManager({ db, payloadDir: tmpdir() });

		const jobId = manager.start({
			raw: templateFor(port),
			mode: "sniper",
			payload_sets: [{ type: "range", from: 1, to: 500 }],
			config: { scheme: "http", concurrency: 1, delay_ms: 30_000 },
		});
		await new Promise((resolve) => setTimeout(resolve, 200));
		const started = Date.now();
		expect(manager.cancel(jobId)).toBe(true);
		await manager.wait(jobId);
		const elapsed = Date.now() - started;

		expect(elapsed).toBeLessThan(1000);
		expect(manager.getJob(jobId)?.state).toBe("cancelled");
	});

	it("pauses and resumes a running job", async () => {
		const port = await origin((_s, res) => {
			res("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
		});
		const db = openDb(":memory:");
		scopeAll(db);
		const manager = new IntruderManager({ db, payloadDir: tmpdir() });

		const jobId = manager.start({
			raw: templateFor(port),
			mode: "sniper",
			payload_sets: [{ type: "range", from: 1, to: 40 }],
			config: { scheme: "http", concurrency: 1, delay_ms: 20 },
		});
		expect(manager.pause(jobId)).toBe(true);
		await new Promise((resolve) => setTimeout(resolve, 120));
		const paused = manager.getJob(jobId);
		expect(paused?.state).toBe("paused");

		expect(manager.resume(jobId)).toBe(true);
		await manager.wait(jobId);
		expect(manager.getJob(jobId)?.state).toBe("done");
	});

	it("survives 1,000 requests with no leaked connections", async () => {
		const port = await origin((_s, res) => {
			res("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
		});
		const db = openDb(":memory:");
		scopeAll(db);
		const manager = new IntruderManager({ db, payloadDir: tmpdir() });

		const jobId = manager.start({
			raw: templateFor(port),
			mode: "sniper",
			payload_sets: [{ type: "range", from: 1, to: 1000 }],
			config: { scheme: "http", concurrency: 8 },
		});
		await manager.wait(jobId);

		expect(manager.getJob(jobId)?.state).toBe("done");
		expect(manager.getJob(jobId)?.completed).toBe(1000);
		expect(manager.listResults(jobId, { limit: 2000 })).toHaveLength(1000);
		// every connection the pool opened was closed again
		await waitForNoOpenSockets();
	}, 60_000);
});

describe("intruder over REST (M9)", () => {
	it("creates a job, lists it and returns its results", async () => {
		const port = await origin((_s, res) => {
			res("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
		});
		const db = openDb(":memory:");
		scopeAll(db);
		const app = createApiTestApp({ db, payloadDir: tmpdir() });
		cleanups.push(() => app.close());

		const created = await app.inject({
			method: "POST",
			url: "/v1/intruder/jobs",
			payload: {
				raw_b64: templateFor(port).toString("base64"),
				mode: "sniper",
				payload_sets: [{ type: "manual", values: ["a", "b"] }],
				config: { scheme: "http" },
			},
		});
		expect(created.statusCode).toBe(201);
		const jobId = created.json().job.id;
		expect(typeof jobId).toBe("number");

		// wait for the job to settle
		await new Promise((resolve) => setTimeout(resolve, 300));

		const listed = await app.inject({
			method: "GET",
			url: "/v1/intruder/jobs",
		});
		expect(listed.statusCode).toBe(200);
		expect(listed.json().jobs).toHaveLength(1);

		const results = await app.inject({
			method: "GET",
			url: `/v1/intruder/jobs/${jobId}/results?sort=res_len&order=desc`,
		});
		expect(results.statusCode).toBe(200);
		expect(results.json().results).toHaveLength(2);
	});

	it("rejects an out-of-scope job with 403 and a bad template with 422", async () => {
		const port = await origin((_s, res) => {
			res("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
		});
		const db = openDb(":memory:"); // no scope rule
		const app = createApiTestApp({ db, payloadDir: tmpdir() });
		cleanups.push(() => app.close());

		const blocked = await app.inject({
			method: "POST",
			url: "/v1/intruder/jobs",
			payload: {
				raw_b64: templateFor(port).toString("base64"),
				mode: "sniper",
				payload_sets: [{ type: "manual", values: ["a"] }],
				config: { scheme: "http" },
			},
		});
		expect(blocked.statusCode).toBe(403);
		expect(blocked.json().error).toBe("out-of-scope");

		const bad = await app.inject({
			method: "POST",
			url: "/v1/intruder/jobs",
			payload: {
				raw_b64: Buffer.from(
					"GET /x HTTP/1.1\r\nHost: h\r\n\r\n",
					"latin1",
				).toString("base64"),
				mode: "sniper",
				payload_sets: [{ type: "manual", values: ["a"] }],
			},
		});
		expect(bad.statusCode).toBe(422);
	});

	it("exposes an abort error type for the shared sender", () => {
		expect(new AbortedError().name).toBe("AbortedError");
	});
});
