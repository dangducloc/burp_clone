// Stage 2.4 — the reproducibility runner: N explicit sends (each charged to
// the network budget, never auto-retried), compared on status + normalized
// body evidence. Disagreement is a `flaky` execution outcome that blocks
// confirmation — never a verdict.
import http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { attachEvidenceLink } from "../engine/cases/repo.js";
import { runRepetitions } from "../engine/cases/reproduce.js";
import { recordCaseRetest } from "../engine/cases/service.js";
import { createExecutionContext } from "../engine/pipeline/execution.js";
import { NetworkBudgetError } from "../engine/pipeline/send_errors.js";
import { sendRaw } from "../engine/pipeline/sender.js";
import { listAuditEntries, openDb } from "../engine/store/repo.js";
import { createApiTestApp } from "./helpers/api.js";

/** @type {Array<import("node:http").Server | undefined>} */
const origins = [];
/** @type {Array<() => Promise<void>>} */
const cleanups = [];
afterEach(async () => {
	for (const c of cleanups.reverse()) await c();
	cleanups.length = 0;
	for (const origin of origins.reverse()) {
		if (origin === undefined) continue;
		origin.closeAllConnections?.();
		await new Promise((resolve) => origin.close(resolve));
	}
	origins.length = 0;
});

/**
 * A loopback origin counting its requests; each hit can carry its own body.
 * @param {(n: number) => { status?: number, body?: string }} responder
 */
async function countingOrigin(responder) {
	let counter = 0;
	const server = http.createServer((_req, res) => {
		const { status = 200, body = "stable" } = responder(++counter);
		const payload = Buffer.from(body, "utf8");
		res.writeHead(status, {
			"content-type": "text/plain",
			"content-length": payload.length,
		});
		res.end(payload);
	});
	await new Promise((resolve) =>
		server.listen(0, "127.0.0.1", () => resolve(undefined)),
	);
	origins.push(server);
	const port = /** @type {import("node:net").AddressInfo} */ (server.address())
		.port;
	return { port, seen: () => counter };
}

/** @param {import("better-sqlite3").Database} db */
function labScope(db) {
	db.prepare(
		`INSERT INTO scope_rule (kind, host_regex, path_regex, enabled, note)
		 VALUES ('include', '127[.]0[.]0[.]1', NULL, 1, 'repro lab')`,
	).run();
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {number} port
 * @param {string} path
 */
async function recordGet(db, port, path) {
	const raw = Buffer.from(
		`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`,
		"latin1",
	);
	return sendRaw({ db, raw, source: "repeater", scheme: "http", port });
}

describe("reproducibility runner (Stage 2.4)", () => {
	it("runs every repetition as an explicit send and reports stable agreement", async () => {
		const db = openDb(":memory:");
		labScope(db);
		const { port, seen } = await countingOrigin(() => ({
			body: "SQL syntax error",
		}));
		const { runs, outcome } = await runRepetitions(db, null, {
			raw: Buffer.from(
				"GET /x HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
				"latin1",
			),
			scheme: "http",
			port,
			repetitions: 3,
		});
		expect(seen()).toBe(3);
		expect(outcome).toBe("stable");
		expect(runs).toHaveLength(3);
		expect(new Set(runs.map((run) => run.flowId)).size).toBe(3);
	});

	it("charges every repetition to the network budget and never auto-retries", async () => {
		const db = openDb(":memory:");
		labScope(db);
		const { port, seen } = await countingOrigin(() => ({ body: "hit" }));
		const execution = createExecutionContext({
			actor: "agent",
			source: "retest",
			maxRequests: 2,
		});
		await expect(
			runRepetitions(db, null, {
				raw: Buffer.from(
					"GET /x HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
					"latin1",
				),
				scheme: "http",
				port,
				repetitions: 3,
				execution,
			}),
		).rejects.toThrow(NetworkBudgetError);
		// two sends landed, the third was refused by budget, no retry happened
		expect(seen()).toBe(2);
		expect(execution.networkRequests).toBe(2);
		expect(
			listAuditEntries(db).some((e) => e.action === "network-budget-exceeded"),
		).toBe(true);
	});

	it("reports flaky when repetitions disagree and refuses a claimed confirmation", async () => {
		const db = openDb(":memory:");
		labScope(db);
		const { port } = await countingOrigin((n) =>
			n % 2 === 0
				? { status: 500, body: "SQL syntax error" }
				: { status: 200, body: "all good" },
		);
		const raw = Buffer.from(
			"GET /x HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
			"latin1",
		);
		const reproduction = await runRepetitions(db, null, {
			raw,
			scheme: "http",
			port,
			repetitions: 3,
		});
		expect(reproduction.outcome).toBe("flaky");
		// through the retest service: a claimed fixed on flaky evidence becomes
		// an inconclusive verdict with the refusal reason (Stage 2.4 + 2.5)
		const caseId = /** @type {number} */ (await appCreateCase(db));
		const baseline = (await recordGet(db, port, "/x")).flowId;
		attachEvidenceLink(db, {
			investigationId: caseId,
			kind: "flow",
			evidenceId: baseline,
			role: "baseline",
		});
		const result = await recordCaseRetest(db, null, {
			caseId,
			baselineFlowId: baseline,
			raw,
			scheme: "http",
			port,
			verdict: "fixed",
			repetitions: 3,
			actor: "user",
		});
		expect(result.outcome).toBe("flaky");
		expect(result.verdict_record).toMatchObject({
			verdict: "inconclusive",
			verdict_source: "operator",
		});
		expect(String(result.verdict_record?.verdict_reason)).toContain("flaky");
		// the lifecycle never reached fixed on flaky evidence
		expect(result.case.investigation.status).toBe("retested");
	});

	it("keeps a stable claimed confirmation as an operator-labelled fixed", async () => {
		const db = openDb(":memory:");
		labScope(db);
		const { port } = await countingOrigin(() => ({
			status: 200,
			body: "patched",
		}));
		const raw = Buffer.from(
			"GET /x HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
			"latin1",
		);
		const caseId = await appCreateCase(db);
		const baseline = (await recordGet(db, port, "/x")).flowId;
		attachEvidenceLink(db, {
			investigationId: caseId,
			kind: "flow",
			evidenceId: baseline,
			role: "baseline",
		});
		const result = await recordCaseRetest(db, null, {
			caseId,
			baselineFlowId: baseline,
			raw,
			scheme: "http",
			port,
			verdict: "fixed",
			repetitions: 3,
			actor: "user",
		});
		expect(result.outcome).toBe("stable");
		expect(result.repetitions).toBe(3);
		expect(result.verdict_record).toMatchObject({
			verdict: "fixed",
			verdict_source: "operator",
		});
		expect(result.case.investigation.status).toBe("fixed");
	});
});

/**
 * Creates one case through the REST surface so lifecycle rules apply.
 * @param {import("better-sqlite3").Database} db
 */
async function appCreateCase(db) {
	const app = createApiTestApp({ db });
	cleanups.push(() => app.close());
	const created = await app.inject({
		method: "POST",
		url: "/v1/cases",
		payload: { title: "repro" },
	});
	return /** @type {number} */ (created.json().investigation.id);
}
