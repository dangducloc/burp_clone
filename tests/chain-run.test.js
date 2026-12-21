// Stage 4.1–4.3 — the production chain: contract validation, typed plan,
// write-ahead intent before any socket, per-step gating (deny routes,
// default-zero write budgets, lab-mode metadata denial), crash recovery into
// needs-resolution, operator resolution, resume without duplicates, and the
// approval discipline (approval binds contract+plan hashes; a plan change
// needs fresh approval).
import http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { canonicalSha256 } from "../engine/cases/canonical.js";
import { runChain } from "../engine/chain/execute.js";
import {
	approveChain,
	cancelChain,
	denyChain,
	getChain,
	planChain,
	resolveStep,
	verifyChain,
} from "../engine/chain/service.js";
import {
	addScopeRule,
	listAuditEntries,
	openDb,
} from "../engine/store/repo.js";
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

/**
 * A loopback origin: benign account reads + a protected delete route.
 */
async function makeOrigin() {
	const server = http.createServer((req, res) => {
		if (req.method === "DELETE" && req.url === "/api/users/1") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ deleted: true }));
			return;
		}
		if (req.url === "/metadata") {
			res.writeHead(200, { "content-type": "text/plain" });
			res.end("secret-metadata");
			return;
		}
		res.writeHead(200, { "content-type": "application/json" });
		res.end(
			JSON.stringify({ id: 1, owner: "alice", secret_note: "alice-note" }),
		);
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
function contractInput(port, overrides = {}) {
	return {
		target: `http://127.0.0.1:${port}`,
		mode: "lab",
		read_allowlist: ["GET ^/api/accounts/\\d+$", "GET ^/health$"],
		deny_routes: ["DELETE ^/api/users/.+", "GET ^/metadata"],
		...overrides,
	};
}

/** @param {number} port @param {number} flowId */
const planFor = (port, flowId) => [
	{ id: "s1", kind: "observe", params: { flow_id: flowId } },
	{
		id: "s2",
		kind: "send",
		params: {
			request_b64: Buffer.from(
				`GET /api/accounts/1 HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`,
				"latin1",
			).toString("base64"),
		},
	},
];

/** @param {string} text */
const b64 = (text) => Buffer.from(text, "latin1").toString("base64");

describe("chain service (Stage 4.2/4.6)", () => {
	it("plans into pending-approval with both hashes; approval binds them", async () => {
		const db = openDb(":memory:");
		labScope(db);
		const { port } = await makeOrigin();
		const baseline = await recordGet(db, port, "/api/accounts/1");
		const planned = planChain(db, {
			contract: contractInput(port),
			plan: planFor(port, baseline.flowId),
			actor: "agent",
		});
		expect(planned.status).toBe("pending-approval");
		expect(planned.contract_hash).toMatch(/^[0-9a-f]{64}$/);
		expect(planned.plan_hash).toBe(
			canonicalSha256([
				{ id: "s1", kind: "observe", params: { flow_id: baseline.flowId } },
				{
					id: "s2",
					kind: "send",
					params: {
						request_b64: Buffer.from(
							`GET /api/accounts/1 HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`,
							"latin1",
						).toString("base64"),
					},
				},
			]),
		);
		const approved = approveChain(db, {
			runId: planned.run_id,
			channel: "cli",
			approverRef: "operator@cli",
			expectedContractHash: planned.contract_hash,
			expectedPlanHash: planned.plan_hash,
		});
		expect(approved).toMatchObject({
			status: "approved",
			approval_channel: "cli",
		});
		const audits = listAuditEntries(db).map((entry) => entry.action);
		expect(audits).toContain("chain-planned");
		expect(audits).toContain("chain-approved");
	});

	it("refuses an approval whose hashes do not match, and denies runs", async () => {
		const db = openDb(":memory:");
		labScope(db);
		const { port } = await makeOrigin();
		const baseline = await recordGet(db, port, "/api/accounts/1");
		const planned = planChain(db, {
			contract: contractInput(port),
			plan: planFor(port, baseline.flowId),
		});
		expect(() =>
			approveChain(db, {
				runId: planned.run_id,
				channel: "ui",
				approverRef: "op",
				expectedContractHash: "0".repeat(64),
				expectedPlanHash: planned.plan_hash,
			}),
		).toThrow(/approval-mismatch/);
		const denied = denyChain(db, { runId: planned.run_id });
		expect(denied?.status).toBe("denied");
	});

	it("refuses plans referencing unknown flows/cases/rules and over-wide step counts", async () => {
		const db = openDb(":memory:");
		labScope(db);
		const { port } = await makeOrigin();
		const recorded = await recordGet(db, port, "/api/accounts/1");
		expect(() =>
			planChain(db, {
				contract: contractInput(port),
				plan: [{ id: "s1", kind: "observe", params: { flow_id: 999 } }],
			}),
		).toThrow(/unknown-flow/);
		expect(() =>
			planChain(db, {
				contract: contractInput(port),
				plan: [
					{
						id: "s1",
						kind: "verdict",
						params: { rule_id: "nope", refs: { probe: ["s0"] } },
					},
				],
			}),
		).toThrow(/unknown-rule/);
		expect(() =>
			planChain(db, {
				contract: contractInput(port, { max_steps: 1 }),
				plan: [
					{ id: "s1", kind: "observe", params: { flow_id: recorded.flowId } },
					{ id: "s2", kind: "observe", params: { flow_id: recorded.flowId } },
				],
			}),
		).toThrow(/out-of-contract/);
	});
});

describe("chain execution (Stage 4.3/4.5)", () => {
	it("runs a gated chain: intent audited before socket, refusal never opens one", async () => {
		const db = openDb(":memory:");
		labScope(db);
		const { port } = await makeOrigin();
		const baseline = await recordGet(db, port, "/api/accounts/1");
		const planned = planChain(db, {
			contract: contractInput(port, {
				write_allowlist: ["POST ^/api/accounts/\\d+$"],
			}),
			plan: [
				...planFor(port, baseline.flowId),
				{
					id: "s3",
					kind: "send",
					params: {
						request_b64: b64(
							`POST /api/accounts/1 HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Length: 2\r\n\r\n{}`,
						),
					},
				},
				{
					id: "s4",
					kind: "send",
					params: {
						request_b64: b64(
							`GET /metadata HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`,
						),
					},
				},
			],
		});
		approveChain(db, {
			runId: planned.run_id,
			channel: "cli",
			approverRef: "operator@cli",
			expectedContractHash: planned.contract_hash,
			expectedPlanHash: planned.plan_hash,
		});
		const result = await runChain(db, null, { runId: planned.run_id });
		const byId = Object.fromEntries(
			result.steps.map((step) => [step.step_id, step]),
		);
		expect(byId.s1?.status).toBe("complete");
		expect(byId.s2?.status).toBe("complete");
		expect(typeof byId.s2?.flow_id).toBe("number");
		// write refused: zero write budget (default) — never reached the socket
		expect(byId.s3?.status).toBe("refused");
		expect(byId.s3?.error).toContain("write-budget-zero");
		// denied route refused before allowlist
		expect(byId.s4?.status).toBe("refused");
		expect(byId.s4?.error).toContain("denied-route");
		const audits = listAuditEntries(db);
		const intents = audits.filter(
			(entry) => entry.action === "chain-send-intent",
		);
		expect(intents.length).toBe(1); // only s2 gated through to intent
		const chainRefusals = audits.filter(
			(entry) => entry.action === "chain-refused",
		);
		expect(chainRefusals.length).toBe(2);
		const verification = verifyChain(db, planned.run_id);
		expect(verification.valid).toBe(true);
		// the run completed with the write never executed
		expect(result.status).toBe("completed");
	});

	it("enters needs-resolution on crash recovery and blocks until resolved", async () => {
		const db = openDb(":memory:");
		labScope(db);
		const { port } = await makeOrigin();
		const baseline = await recordGet(db, port, "/api/accounts/1");
		const planned = planChain(db, {
			contract: contractInput(port),
			plan: [
				...planFor(port, baseline.flowId),
				{ id: "s3", kind: "observe", params: { flow_id: baseline.flowId } },
			],
		});
		approveChain(db, {
			runId: planned.run_id,
			channel: "cli",
			approverRef: "op",
			expectedContractHash: planned.contract_hash,
			expectedPlanHash: planned.plan_hash,
		});
		// simulate a crash between intent and terminal commit
		db.prepare(
			"UPDATE chain_step SET status = 'intent', intent_ms = ? WHERE step_id = 's1'",
		).run(Date.now());
		await expect(runChain(db, null, { runId: planned.run_id })).rejects.toThrow(
			/needs-resolution/,
		);
		const chain = getChain(db, planned.run_id);
		expect(chain?.run.status).toBe("needs-resolution");
		const crashed = chain?.steps.find((step) => step.step_id === "s1");
		expect(crashed?.status).toBe("unknown");
		// later steps did not run
		const later = chain?.steps.find((step) => step.step_id === "s3");
		expect(later?.status).toBe("pending");
		// operator resolution (with a reason) unblocks the run
		resolveStep(db, {
			runId: planned.run_id,
			stepId: "s1",
			resolution: "succeeded",
			reason: "verified in the fixture that the send landed",
		});
		expect(getChain(db, planned.run_id)?.run.status).toBe("approved");
		// resume completes the remaining steps without duplicating s2
		await runChain(db, null, { runId: planned.run_id });
		const resumed = getChain(db, planned.run_id);
		const sendSteps =
			resumed?.steps.filter((step) => step.step_id === "s2") ?? [];
		expect(sendSteps).toHaveLength(1);
		expect(resumed?.run.status).toBe("completed");
	});

	it("cancellation between steps leaves nothing running", async () => {
		const db = openDb(":memory:");
		labScope(db);
		const { port } = await makeOrigin();
		const baseline = await recordGet(db, port, "/api/accounts/1");
		const planned = planChain(db, {
			contract: contractInput(port),
			plan: [
				...planFor(port, baseline.flowId),
				{ id: "s3", kind: "observe", params: { flow_id: baseline.flowId } },
			],
		});
		approveChain(db, {
			runId: planned.run_id,
			channel: "cli",
			approverRef: "op",
			expectedContractHash: planned.contract_hash,
			expectedPlanHash: planned.plan_hash,
		});
		// cancel while "running": the runner observes the flag and stops
		db.prepare("UPDATE chain_run SET status = 'running' WHERE id = ?").run(
			planned.run_id,
		);
		cancelChain(db, { runId: planned.run_id });
		const result = await runChain(db, null, { runId: planned.run_id });
		expect(result.status).toBe("cancelled");
		const pending = result.steps.filter((step) => step.status === "pending");
		expect(pending.length).toBeGreaterThan(0);
	});

	it("records the send through the shared sender with source=chain", async () => {
		const db = openDb(":memory:");
		labScope(db);
		const { port } = await makeOrigin();
		const baseline = await recordGet(db, port, "/api/accounts/1");
		const planned = planChain(db, {
			contract: contractInput(port),
			plan: planFor(port, baseline.flowId),
		});
		approveChain(db, {
			runId: planned.run_id,
			channel: "cli",
			approverRef: "op",
			expectedContractHash: planned.contract_hash,
			expectedPlanHash: planned.plan_hash,
		});
		await runChain(db, null, { runId: planned.run_id });
		const chain = getChain(db, planned.run_id);
		const sendStep = chain?.steps.find((step) => step.step_id === "s2");
		const flow = /** @type {Record<string, any>} */ (
			db.prepare("SELECT * FROM flow WHERE id = ?").get(sendStep?.flow_id)
		);
		expect(flow.source).toBe("chain");
		expect(flow.state).toBe("complete");
		// network budget audit: the shared sender recorded the request
		expect(
			listAuditEntries(db).some((entry) => entry.action === "network-request"),
		).toBe(true);
	});

	it("gates through the REST surface: plan → approve → run via API", async () => {
		const db = openDb(":memory:");
		labScope(db);
		const { port } = await makeOrigin();
		const baseline = await recordGet(db, port, "/api/accounts/1");
		const app = createApiTestApp({ db });
		const created = await app.inject({
			method: "POST",
			url: "/v1/chains",
			payload: {
				contract: contractInput(port),
				plan: planFor(port, baseline.flowId),
			},
		});
		expect(created.statusCode).toBe(201);
		const planned = created.json();
		const run = await app.inject({
			method: "POST",
			url: `/v1/chains/${planned.run_id}/run`,
		});
		// running before approval is refused
		expect(run.statusCode).toBe(400);
		const approved = await app.inject({
			method: "POST",
			url: `/v1/chains/${planned.run_id}/approve`,
			payload: {
				contract_hash: planned.contract_hash,
				plan_hash: planned.plan_hash,
				approver_ref: "operator@ui",
			},
		});
		expect(approved.json().status).toBe("approved");
		const ran = await app.inject({
			method: "POST",
			url: `/v1/chains/${planned.run_id}/run`,
		});
		expect(ran.json().status).toBe("completed");
		const inspected = await app.inject({
			method: "GET",
			url: `/v1/chains/${planned.run_id}`,
		});
		expect(inspected.json().steps).toHaveLength(2);
	});
});
