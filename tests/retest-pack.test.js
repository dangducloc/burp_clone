// Stage 6 — the retest pack: a confirmed case replays from its POC v1
// template under its OWN approved retest contract. Nothing sends before
// approval; probes re-materialize per repetition; verdicts reuse the Stage 2
// rules (confirm needs a fresh benign control + marker differential; fixed
// needs a still-vulnerable positive control on the same environment); crash
// mid-retest halts in needs-resolution; snapshots carry templates but never
// the retest contracts.

import { mkdtempSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createPocTemplate } from "../engine/cases/poc_v1.js";
import { planRetest } from "../engine/cases/retest_pack.js";
import { getCaseVerdict } from "../engine/cases/verdict.js";
import { runChain } from "../engine/chain/execute.js";
import { approveChain, getChain } from "../engine/chain/service.js";
import {
	exportProjectSnapshot,
	mergeProjectSnapshot,
} from "../engine/project/snapshot.js";
import { addScopeRule, openDb } from "../engine/store/repo.js";
import { createApiTestApp } from "./helpers/api.js";
import { recordGet } from "./helpers/flow.js";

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
 * A loopback origin serving one endpoint whose body depends on the request:
 * the benign path answers `benign`, the probe path answers the marker.
 * `vulnerable=false` simulates a patched target (probe no longer matches).
 */
async function makeOrigin({ vulnerable = true } = {}) {
	const server = http.createServer((req, res) => {
		const body =
			req.url === "/api/download?avatar=1"
				? vulnerable
					? "BLOOD-XXSS-MARKER"
					: "patched-safe"
				: "benign-normal-content";
		res.writeHead(200, { "content-type": "text/plain" });
		res.end(body);
	});
	await new Promise((resolve) =>
		server.listen(0, "127.0.0.1", () => resolve(undefined)),
	);
	origins.push(server);
	const port = /** @type {import("node:net").AddressInfo} */ (server.address())
		.port;
	return { port };
}

/**
 * Sets up a case with baseline evidence + a POC v1 template against the
 * origin's probe route, the way an operator would after confirming.
 * @param {import("better-sqlite3").Database} db
 * @param {number} port
 */
async function makeCaseWithPoc(db, port) {
	addScopeRule(db, {
		kind: "include",
		hostRegex: "127[.]0[.]0[.]1",
		note: "retest lab",
	});
	// the baseline is recorded the way a proxy sees a non-default port: the
	// Host header names the full origin (a chain's Host pin requires it)
	const baseline = await recordGet(db, port, "/api/profile", {
		host: `127.0.0.1:${port}`,
	});
	const { createCase } = await import("../engine/cases/service.js");
	const caseId = createCase(db, {
		title: "reflected XSS in avatar download",
		severity: "high",
		baselineFlowId: baseline.flowId,
	}).investigation.id;
	const poc = createPocTemplate(db, {
		investigationId: caseId,
		name: "avatar xss probe",
		template: {
			version: 1,
			request: {
				method: "GET",
				scheme: "http",
				host: "127.0.0.1",
				port,
				path: "/api/download?avatar=1",
				headers: [{ name: "accept", value: "text/html" }],
			},
		},
		expectation: {
			probe_contains: "BLOOD-XXSS-MARKER",
		},
	});
	return { caseId, pocId: Number(/** @type {any} */ (poc).id) };
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {{ run_id: number, contract_hash: string, plan_hash: string }} planned
 * @param {"cli" | "ui"} [channel]
 */
const approvePlanned = (db, planned, channel = "cli") =>
	approveChain(db, {
		runId: planned.run_id,
		channel: /** @type {"cli" | "ui"} */ (channel),
		approverRef: `operator@${channel}`,
		expectedContractHash: planned.contract_hash,
		expectedPlanHash: planned.plan_hash,
	});

describe("retest pack planning (Stage 6)", () => {
	it("compiles a pending-approval recipe with a tight contract and sends nothing", async () => {
		const db = openDb(":memory:");
		const { port } = await makeOrigin();
		const { caseId, pocId } = await makeCaseWithPoc(db, port);
		const planned = planRetest(db, caseId, pocId, { repetitions: 2 });
		expect(planned.status).toBe("pending-approval");
		// the plan: control derive+send, 2×(probe derive+send), verdict
		const chain = getChain(db, planned.run_id);
		expect(chain?.steps.map((step) => step.kind)).toEqual([
			"derive",
			"send",
			"derive",
			"send",
			"derive",
			"send",
			"verdict",
		]);
		// contract is the narrowest possible: the two routes, exact budgets
		const contract = chain?.run.contract;
		expect(contract.target).toBe(`http://127.0.0.1:${port}`);
		expect(contract.read_allowlist).toEqual([
			"GET ^/api/profile$",
			"GET ^/api/download\\?avatar=1$",
		]);
		expect(contract.probe_allowlist).toEqual([
			"GET ^/api/download\\?avatar=1$",
		]);
		expect(contract.write_allowlist).toEqual([]);
		expect(contract).toMatchObject({
			mode: "lab",
			write_budget: 0,
			probe_budget: 2,
			max_sends: 3,
		});
		// nothing has been sent: no probe flow exists yet
		expect(
			/** @type {{ n: number }} */ (
				db
					.prepare(
						"SELECT COUNT(*) AS n FROM flow WHERE target LIKE '/api/download%'",
					)
					.get()
			).n,
		).toBe(0);
		const audits = /** @type {unknown[]} */ (
			db
				.prepare("SELECT action FROM audit_log WHERE action = 'retest-planned'")
				.all()
		);
		expect(audits).toHaveLength(1);
	});

	it("refuses planning without a baseline, with a foreign POC, or an expired POC", async () => {
		const db = openDb(":memory:");
		const { port } = await makeOrigin();
		addScopeRule(db, {
			kind: "include",
			hostRegex: "127[.]0[.]0[.]1",
			note: "retest lab",
		});
		const baseline = await recordGet(db, port, "/api/profile");
		const { createCase } = await import("../engine/cases/service.js");
		const caseId = createCase(db, {
			title: "no baseline case",
			baselineFlowId: baseline.flowId,
		}).investigation.id;
		// a case with NO baseline evidence cannot compile a control
		const noBaseline = createCase(db, { title: "empty case" }).investigation.id;
		const poc = createPocTemplate(db, {
			investigationId: noBaseline,
			template: {
				version: 1,
				request: {
					method: "GET",
					scheme: "http",
					host: "127.0.0.1",
					port,
					path: "/api/download",
				},
			},
			expectation: { probe_contains: "x" },
		});
		expect(() =>
			planRetest(db, noBaseline, Number(/** @type {any} */ (poc).id)),
		).toThrow(/retest-needs-baseline/);
		// a POC from another case is refused
		expect(() =>
			planRetest(db, caseId, Number(/** @type {any} */ (poc).id)),
		).toThrow(/poc-not-in-case/);
		// an expired POC is refused before anything is planned
		const expired = createPocTemplate(db, {
			investigationId: noBaseline,
			template: {
				version: 1,
				request: {
					method: "GET",
					scheme: "http",
					host: "127.0.0.1",
					port,
					path: "/api/download",
				},
			},
			expectation: { probe_contains: "x" },
			expiresMs: -1,
		});
		expect(() =>
			planRetest(db, noBaseline, Number(/** @type {any} */ (expired).id)),
		).toThrow(/poc-expired/);
	});

	it("gates through REST: plan → approve → run → rule-derived verdict", async () => {
		const db = openDb(":memory:");
		const { port } = await makeOrigin();
		const { caseId, pocId } = await makeCaseWithPoc(db, port);
		const app = createApiTestApp({ db });
		const planned = await app.inject({
			method: "POST",
			url: `/v1/cases/${caseId}/retest-pack`,
			payload: { poc_id: pocId, repetitions: 3 },
		});
		expect(planned.statusCode).toBe(201);
		const runId = planned.json().run_id;
		// running before approval is refused (no pre-contract sends)
		const early = await app.inject({
			method: "POST",
			url: `/v1/chains/${runId}/run`,
		});
		expect(early.statusCode).toBe(400);
		approvePlanned(db, planned.json());
		const ran = await app.inject({
			method: "POST",
			url: `/v1/chains/${runId}/run`,
		});
		expect(ran.json().status).toBe("completed");
		const verdict = getCaseVerdict(db, caseId);
		expect(verdict).toMatchObject({
			verdict: "confirmed",
			verdict_source: "rule",
		});
		// every repetition + the control landed as case evidence (role tagged)
		const evidence = /** @type {{ role: string }[]} */ (
			db
				.prepare(
					"SELECT role FROM evidence_link WHERE investigation_id = ? AND kind = 'flow'",
				)
				.all(caseId)
		);
		expect(evidence.filter((row) => row.role === "baseline").length).toBe(2);
		expect(evidence.filter((row) => row.role === "proof").length).toBe(3);
	});
});

describe("retest outcomes (Stage 6)", () => {
	it("yields the same verdicts on replay and records fixed only with a valid positive control", async () => {
		const db = openDb(":memory:");
		const { port } = await makeOrigin({ vulnerable: true });
		const { caseId, pocId } = await makeCaseWithPoc(db, port);
		// replay #1: confirm (fresh control + 3 identical probes)
		const first = planRetest(db, caseId, pocId, { repetitions: 3 });
		approvePlanned(db, first);
		await runChain(db, null, { runId: first.run_id });
		expect(getCaseVerdict(db, caseId)).toMatchObject({ verdict: "confirmed" });

		// the target gets patched; a still-vulnerable positive control exists
		const patched = await makeOrigin({ vulnerable: false });
		expect(patched.port).not.toBe(port);
		const positive = await recordGet(db, port, "/api/download?avatar=1", {
			host: `127.0.0.1:${port}`,
		});
		// re-point the case's POC at the patched origin: a new template (a
		// template is immutable data — the patched target is a new recipe)
		const poc2 = createPocTemplate(db, {
			investigationId: caseId,
			template: {
				version: 1,
				request: {
					method: "GET",
					scheme: "http",
					host: "127.0.0.1",
					port: patched.port,
					path: "/api/download?avatar=1",
				},
			},
			expectation: { probe_contains: "BLOOD-XXSS-MARKER" },
		});
		// fixed WITHOUT a positive control is refused at plan time
		expect(() =>
			planRetest(db, caseId, Number(/** @type {any} */ (poc2).id), {
				mode: "fixed",
			}),
		).toThrow(/positive_control_flow_id/);
		// fixed with a BROKEN positive control (never matched the marker — the
		// benign profile page) cannot yield fixed
		const benign = await recordGet(db, patched.port, "/api/profile", {
			host: `127.0.0.1:${patched.port}`,
		});
		const broken = planRetest(
			db,
			caseId,
			Number(/** @type {any} */ (poc2).id),
			{
				mode: "fixed",
				positiveControlFlowId: benign.flowId,
			},
		);
		approvePlanned(db, broken);
		await runChain(db, null, { runId: broken.run_id });
		const brokenChain = getChain(db, broken.run_id);
		const brokenVerdictStep = brokenChain?.steps.find(
			(step) => step.kind === "verdict",
		);
		expect(brokenVerdictStep?.status).toBe("failed");
		expect(brokenVerdictStep?.error).toContain(
			"fixed-requires-valid-positive-control",
		);
		expect(getCaseVerdict(db, caseId)?.verdict).not.toBe("fixed");

		// fixed with a positive control from ANOTHER origin: the retest
		// contract pins ONE origin, so the control replay is refused at the
		// send gate before any socket — same-environment is enforced by the
		// contract itself, not by the rule alone.
		const crossEnv = planRetest(
			db,
			caseId,
			Number(/** @type {any} */ (poc2).id),
			{
				mode: "fixed",
				positiveControlFlowId: positive.flowId,
			},
		);
		approvePlanned(db, crossEnv);
		await runChain(db, null, { runId: crossEnv.run_id });
		const crossStep = getChain(db, crossEnv.run_id)?.steps.find(
			(step) => step.step_id === "positive-send",
		);
		expect(crossStep?.status).toBe("refused");
		expect(crossStep?.error).toContain("target-outside-contract");
		expect(getCaseVerdict(db, caseId)?.verdict).not.toBe("fixed");
	});

	it("runs a fixed retest against one origin: patched probe + vulnerable control → fixed", async () => {
		const db = openDb(":memory:");
		// one origin, TWO routes: the patched probe route and a still-vulnerable
		// positive-control route — same environment by construction.
		const server = http.createServer((req, res) => {
			const body = req.url?.startsWith("/old/vuln")
				? "BLOOD-XXSS-MARKER"
				: "patched-safe";
			res.writeHead(200, { "content-type": "text/plain" });
			res.end(body);
		});
		await new Promise((resolve) =>
			server.listen(0, "127.0.0.1", () => resolve(undefined)),
		);
		origins.push(server);
		const port = /** @type {import("node:net").AddressInfo} */ (
			server.address()
		).port;
		addScopeRule(db, {
			kind: "include",
			hostRegex: "127[.]0[.]0[.]1",
			note: "retest lab",
		});
		const baseline = await recordGet(db, port, "/api/profile", {
			host: `127.0.0.1:${port}`,
		});
		const { createCase } = await import("../engine/cases/service.js");
		const caseId = createCase(db, {
			title: "patched case",
			baselineFlowId: baseline.flowId,
		}).investigation.id;
		const poc = createPocTemplate(db, {
			investigationId: caseId,
			template: {
				version: 1,
				request: {
					method: "GET",
					scheme: "http",
					host: "127.0.0.1",
					port,
					path: "/api/download?avatar=1",
				},
			},
			expectation: { probe_contains: "BLOOD-XXSS-MARKER" },
		});
		const positive = await recordGet(db, port, "/old/vuln", {
			host: `127.0.0.1:${port}`,
		});
		const planned = planRetest(
			db,
			caseId,
			Number(/** @type {any} */ (poc).id),
			{
				mode: "fixed",
				positiveControlFlowId: positive.flowId,
				repetitions: 2,
			},
		);
		approvePlanned(db, planned);
		const ran = await runChain(db, null, { runId: planned.run_id });
		expect(ran.status).toBe("completed");
		expect(getCaseVerdict(db, caseId)).toMatchObject({
			verdict: "fixed",
			verdict_source: "rule",
		});
	});

	it("halts in needs-resolution on a crash mid-retest and resumes after resolution", async () => {
		const db = openDb(":memory:");
		const { port } = await makeOrigin();
		const { caseId, pocId } = await makeCaseWithPoc(db, port);
		const planned = planRetest(db, caseId, pocId, { repetitions: 2 });
		approvePlanned(db, planned);
		// simulate a crash after the control-send intent
		db.prepare(
			"UPDATE chain_step SET status = 'intent', intent_ms = ? WHERE run_id = ? AND step_id = 'control-send'",
		).run(Date.now(), planned.run_id);
		const { reconcileCrashedSteps } = await import("../engine/chain/store.js");
		expect(reconcileCrashedSteps(db, planned.run_id)).toBe(1);
		await expect(runChain(db, null, { runId: planned.run_id })).rejects.toThrow(
			/needs-resolution/,
		);
		const { resolveStep } = await import("../engine/chain/service.js");
		resolveStep(db, {
			runId: planned.run_id,
			stepId: "control-send",
			resolution: "succeeded",
			reason: "fixture log shows the control request landed",
		});
		const ran = await runChain(db, null, { runId: planned.run_id });
		expect(ran.status).toBe("completed");
		// the probes were not duplicated by the resume
		const probeSends = getChain(db, planned.run_id)?.steps.filter((step) =>
			step.step_id.startsWith("probe-send-"),
		);
		expect(probeSends).toHaveLength(2);
	});

	it("keeps retest contracts out of merged projects (authorization never travels)", async () => {
		const db = openDb(":memory:");
		const { port } = await makeOrigin();
		const { caseId, pocId } = await makeCaseWithPoc(db, port);
		planRetest(db, caseId, pocId, { repetitions: 1 });
		const dir = mkdtempSync(join(tmpdir(), "bc-retest-snap-"));
		// the raw backup (trusted-local) carries the full database; the MERGE
		// applies the policy: chain authorization state is dropped, templates
		// travel
		exportProjectSnapshot(db, join(dir, "blobs"), join(dir, "snap.sqlite"));
		const live = openDb(join(dir, "live.sqlite"));
		const liveBlobs = join(dir, "live-blobs");
		const merged = /** @type {{ investigations: number }} */ (
			mergeProjectSnapshot(live, liveBlobs, join(dir, "snap.sqlite"))
		);
		expect(merged.investigations).toBe(1);
		expect(
			/** @type {{ n: number }} */ (
				live.prepare("SELECT COUNT(*) AS n FROM chain_run").get()
			).n,
		).toBe(0);
		expect(
			/** @type {{ n: number }} */ (
				live.prepare("SELECT COUNT(*) AS n FROM chain_step").get()
			).n,
		).toBe(0);
		// the template travels (replay material), the pending approval does not
		expect(
			/** @type {{ n: number }} */ (
				live.prepare("SELECT COUNT(*) AS n FROM poc_template").get()
			).n,
		).toBe(1);
		live.close();
		db.close();
	});
});
