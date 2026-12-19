// Phase 3 Stage 0.7 — Intruder macros refresh before EVERY request, not once
// per job. A rotating CSRF token stays valid across iterations; a failed
// refresh records a typed error and sends nothing (no silent stale token).
import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
	addScopeRule,
	listAuditEntries,
	listFlows,
	openDb,
} from "../engine/store/repo.js";
import { IntruderManager } from "../engine/tools/intruder/index.js";
import { MacroManager } from "../engine/tools/macro/manager.js";

/** @type {Array<() => Promise<void>>} */
const cleanups = [];
afterEach(async () => {
	for (const c of cleanups.reverse()) await c();
	cleanups.length = 0;
});

/**
 * Origin serving a login page with a token that ROTATES on every fetch, and
 * recording the submissions it accepts.
 * @param {(seen: string) => void} onSubmission
 * @returns {Promise<{ port: number, tokens: string[] }>}
 */
async function rotatingOrigin(onSubmission) {
	/** @type {string[]} */
	const tokens = [];
	let counter = 0;
	const server = net.createServer((sock) => {
		/** @type {Buffer[]} */
		const chunks = [];
		sock.on("error", () => {});
		sock.on("data", (d) => {
			chunks.push(/** @type {Buffer} */ (d));
			const seen = Buffer.concat(chunks).toString("latin1");
			const headEnd = seen.indexOf("\r\n\r\n");
			if (headEnd === -1) return;
			if (seen.startsWith("GET /login")) {
				counter += 1;
				const token = `tok-${counter}`;
				tokens.push(token);
				const page = `<input name="csrf" value="${token}">`;
				sock.write(
					Buffer.from(
						`HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: ${page.length}\r\n\r\n${page}`,
						"latin1",
					),
				);
			} else {
				onSubmission(seen);
				sock.write(
					Buffer.from("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok"),
				);
			}
			chunks.length = 0;
		});
	});
	await new Promise((resolve) =>
		server.listen(0, "127.0.0.1", () => resolve(undefined)),
	);
	const port = /** @type {import("node:net").AddressInfo} */ (server.address())
		.port;
	cleanups.push(async () => {
		await new Promise((resolve) => server.close(() => resolve(undefined)));
	});
	return { port, tokens };
}

describe("intruder macro refresh (Stage 0.7)", () => {
	it("submits every iteration with a FRESH token from a re-run macro", async () => {
		/** @type {string[]} */
		const accepted = [];
		const { port } = await rotatingOrigin((seen) => accepted.push(seen));
		const db = openDb(":memory:");
		addScopeRule(db, { kind: "include", hostRegex: "127\\.0\\.0\\.1" });
		const macroManager = new MacroManager({ db });
		const macroId = macroManager.create({
			name: "login csrf",
			raw: Buffer.from(
				`GET /login HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`,
				"latin1",
			),
			extractions: [{ name: "csrf", pattern: 'name="csrf" value="([^"]+)"' }],
		});
		const intruder = new IntruderManager({
			db,
			macros: macroManager,
		});
		const template = Buffer.from(
			`POST /submit HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\nContent-Length: 15\r\n\r\ncsrf={{csrf}}&p=\xA7a\xA7`,
			"latin1",
		);
		const jobId = intruder.start({
			raw: template,
			mode: "sniper",
			payload_sets: [{ type: "manual", values: ["1", "2", "3"] }],
			config: { scheme: "http", macro_ids: [macroId], concurrency: 1 },
		});
		await intruder.wait(jobId);

		const job = intruder.getJob(jobId);
		expect(job?.state).toBe("done");
		expect(job?.completed).toBe(3);
		// baseline + 3 iterations, every submission with a distinct fresh
		// token — the macro ran again before each request, not once per job
		expect(accepted).toHaveLength(4);
		const sentTokens = accepted.map(
			(s) => /csrf=(tok-\d+)/.exec(s)?.[1] ?? "none",
		);
		expect(new Set(sentTokens).size).toBe(4);
		expect(sentTokens.every((t) => t.startsWith("tok-"))).toBe(true);
		// no literal placeholder ever reached the wire
		expect(accepted.every((s) => !s.includes("{{csrf}}"))).toBe(true);
	}, 15000);

	it("records a typed error and sends nothing when the refresh fails", async () => {
		/** @type {string[]} */
		const accepted = [];
		const { port } = await rotatingOrigin((seen) => accepted.push(seen));
		const db = openDb(":memory:");
		addScopeRule(db, { kind: "include", hostRegex: "127\\.0\\.0\\.1" });
		const macroManager = new MacroManager({ db });
		// extraction pattern matches nothing on the page: refresh yields no token
		const macroId = macroManager.create({
			name: "broken extraction",
			raw: Buffer.from(
				`GET /login HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`,
				"latin1",
			),
			extractions: [{ name: "csrf", pattern: 'value="nope-([^"]+)"' }],
		});
		const intruder = new IntruderManager({ db, macros: macroManager });
		const template = Buffer.from(
			`POST /submit HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\nContent-Length: 15\r\n\r\ncsrf={{csrf}}&p=\xA7a\xA7`,
			"latin1",
		);
		const jobId = intruder.start({
			raw: template,
			mode: "sniper",
			payload_sets: [{ type: "manual", values: ["1", "2"] }],
			config: { scheme: "http", macro_ids: [macroId] },
		});
		await intruder.wait(jobId);

		const results = intruder.listResults(jobId, { limit: 10 });
		expect(results).toHaveLength(2);
		expect(results.every((r) => r.error === "macro-refresh-failed")).toBe(true);
		// no request with a stale or literal token ever hit the wire
		expect(accepted).toHaveLength(0);
		expect(listFlows(db, { source: "intruder" })).toHaveLength(0);
		const audit = listAuditEntries(db);
		expect(
			audit.some((a) => a.action === "intruder-macro-refresh-failed"),
		).toBe(true);
	}, 15000);
});
