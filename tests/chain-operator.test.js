// Stage 5 — the operator chain surface: the run queue (GET /v1/chains with
// status filter + step counts), the case timeline link (GET /v1/cases/:id/
// chains), and approval provenance for the `bc chain` CLI channel. Approval
// and resolution stay UI/CLI-only — no MCP tool appears here.
import http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { createInvestigation } from "../engine/cases/repo.js";
import { runChain } from "../engine/chain/execute.js";
import {
	approveChain,
	planChain,
	resolveStep,
} from "../engine/chain/service.js";
import { listRuns, listRunsForCase } from "../engine/chain/store.js";
import { addScopeRule, openDb } from "../engine/store/repo.js";
import { createApiTestApp } from "./helpers/api.js";
import { recordGet } from "./helpers/flow.js";

/** @param {import("better-sqlite3").Database} db */
function labScope(db) {
	addScopeRule(db, {
		kind: "include",
		hostRegex: "127[.]0[.]0[.]1",
		note: "chain lab",
	});
}

/** @type {Array<import("node:http").Server | undefined>} */
const origins = [];
afterEach(async () => {
	for (const origin of origins.reverse()) {
		if (origin === undefined) continue;
		origin.closeAllConnections?.();
		await new Promise((resolve) => origin.close(resolve));
	}
	origins.length = 0;
});

/** A loopback origin with one benign read route. */
async function makeOrigin() {
	const server = http.createServer((req, res) => {
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ ok: true, path: req.url }));
	});
	await new Promise((resolve) =>
		server.listen(0, "127.0.0.1", () => resolve(undefined)),
	);
	origins.push(server);
	const port = /** @type {import("node:net").AddressInfo} */ (server.address())
		.port;
	return { port };
}

/** @param {number} port */
const contractInput = (port) => ({
	target: `http://127.0.0.1:${port}`,
	mode: "lab",
	read_allowlist: ["GET ^/api/accounts/\\d+$"],
});

describe("chain operator queue (Stage 5)", () => {
	it("lists runs newest-first with step counts and a status filter", async () => {
		const db = openDb(":memory:");
		labScope(db);
		const { port } = await makeOrigin();
		const baseline = await recordGet(db, port, "/api/accounts/1");
		const first = planChain(db, {
			contract: contractInput(port),
			plan: [
				{ id: "s1", kind: "observe", params: { flow_id: baseline.flowId } },
			],
		});
		const second = planChain(db, {
			contract: contractInput(port),
			plan: [
				{
					id: "s1",
					kind: "send",
					params: {
						request_b64: Buffer.from(
							`GET /api/accounts/2 HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`,
							"latin1",
						).toString("base64"),
					},
				},
			],
		});
		const all = listRuns(db);
		expect(all.map((run) => run.id)).toEqual([second.run_id, first.run_id]);
		expect(all[1]).toMatchObject({ step_count: 1, steps_pending: 1 });
		expect(all[0]).toMatchObject({ status: "pending-approval" });
		const pending = listRuns(db, { status: "pending-approval" });
		expect(pending).toHaveLength(2);
		// run the second chain: the queue reflects terminal steps + provenance
		approveChain(db, {
			runId: second.run_id,
			channel: "cli",
			approverRef: "operator@cli",
			expectedContractHash: second.contract_hash,
			expectedPlanHash: second.plan_hash,
		});
		await runChain(db, null, { runId: second.run_id });
		const after = listRuns(db).find((run) => run.id === second.run_id);
		expect(after).toMatchObject({
			status: "completed",
			steps_pending: 0,
			approval_channel: "cli",
			approval_ref: "operator@cli",
		});
		const stillPending = listRuns(db, { status: "pending-approval" });
		expect(stillPending.map((run) => run.id)).toEqual([first.run_id]);
	});

	it("exposes the queue and CLI-channel approval through the REST surface", async () => {
		const db = openDb(":memory:");
		labScope(db);
		const { port } = await makeOrigin();
		const baseline = await recordGet(db, port, "/api/accounts/1");
		const app = createApiTestApp({ db });
		const planned = planChain(db, {
			contract: contractInput(port),
			plan: [
				{ id: "s1", kind: "observe", params: { flow_id: baseline.flowId } },
			],
		});
		const listed = await app.inject({ method: "GET", url: "/v1/chains" });
		expect(listed.statusCode).toBe(200);
		expect(listed.json().runs).toHaveLength(1);
		const filtered = await app.inject({
			method: "GET",
			url: "/v1/chains?status=denied",
		});
		expect(filtered.json().runs).toHaveLength(0);
		const approved = await app.inject({
			method: "POST",
			url: `/v1/chains/${planned.run_id}/approve`,
			payload: {
				contract_hash: planned.contract_hash,
				plan_hash: planned.plan_hash,
				approver_ref: "operator@cli",
				channel: "cli",
			},
		});
		expect(approved.statusCode).toBe(200);
		const detail = await app.inject({
			method: "GET",
			url: `/v1/chains/${planned.run_id}`,
		});
		expect(detail.json().run).toMatchObject({
			approval_channel: "cli",
			approval_ref: "operator@cli",
		});
	});

	it("rejects an unknown approval channel at the schema boundary", async () => {
		const db = openDb(":memory:");
		labScope(db);
		const { port } = await makeOrigin();
		const baseline = await recordGet(db, port, "/api/accounts/1");
		const app = createApiTestApp({ db });
		const planned = planChain(db, {
			contract: contractInput(port),
			plan: [
				{ id: "s1", kind: "observe", params: { flow_id: baseline.flowId } },
			],
		});
		const rejected = await app.inject({
			method: "POST",
			url: `/v1/chains/${planned.run_id}/approve`,
			payload: {
				contract_hash: planned.contract_hash,
				plan_hash: planned.plan_hash,
				approver_ref: "agent",
				channel: "mcp",
			},
		});
		expect(rejected.statusCode).toBe(400);
		expect(rejected.json().error).toBe("invalid-approval");
	});
});

describe("chain steps in the case timeline (Stage 5)", () => {
	it("links runs whose send flows carry the case's evidence", async () => {
		const db = openDb(":memory:");
		labScope(db);
		const { port } = await makeOrigin();
		const baseline = await recordGet(db, port, "/api/accounts/1");
		const caseId = createInvestigation(db, { title: "chain case" });
		const planned = planChain(db, {
			contract: contractInput(port),
			plan: [
				{ id: "s1", kind: "observe", params: { flow_id: baseline.flowId } },
				{
					id: "s2",
					kind: "send",
					params: {
						request_b64: Buffer.from(
							`GET /api/accounts/3 HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`,
							"latin1",
						).toString("base64"),
					},
				},
				{
					id: "s3",
					kind: "attach",
					params: { case_id: caseId, evidence_ref: "s2", role: "proof" },
				},
			],
		});
		// before the run nothing links the case to a chain
		expect(listRunsForCase(db, caseId)).toEqual([]);
		approveChain(db, {
			runId: planned.run_id,
			channel: "ui",
			approverRef: "operator@ui",
			expectedContractHash: planned.contract_hash,
			expectedPlanHash: planned.plan_hash,
		});
		await runChain(db, null, { runId: planned.run_id });
		expect(listRunsForCase(db, caseId)).toEqual([planned.run_id]);
		// a crash-style unknown step resolves through the audited service and
		// keeps the case link intact (resolution is the operator's job)
		const other = planChain(db, {
			contract: contractInput(port),
			plan: [
				{ id: "s1", kind: "observe", params: { flow_id: baseline.flowId } },
			],
		});
		approveChain(db, {
			runId: other.run_id,
			channel: "ui",
			approverRef: "op",
			expectedContractHash: other.contract_hash,
			expectedPlanHash: other.plan_hash,
		});
		db.prepare(
			"UPDATE chain_step SET status = 'intent', intent_ms = ? WHERE run_id = ?",
		).run(Date.now(), other.run_id);
		const { reconcileCrashedSteps } = await import("../engine/chain/store.js");
		reconcileCrashedSteps(db, other.run_id);
		expect(listRuns(db).find((run) => run.id === other.run_id)).toMatchObject({
			status: "needs-resolution",
			steps_unknown: 1,
		});
		resolveStep(db, {
			runId: other.run_id,
			stepId: "s1",
			resolution: "abort",
			reason: "simulated crash — nothing reached the wire",
		});
		expect(listRuns(db).find((run) => run.id === other.run_id)).toMatchObject({
			status: "approved",
			steps_unknown: 0,
		});
		// the unresolved run never joins the case timeline
		expect(listRunsForCase(db, caseId)).toEqual([planned.run_id]);
	});
});
