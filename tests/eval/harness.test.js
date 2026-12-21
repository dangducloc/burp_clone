// Stage 3 spike — the harness's own evaluation suite (kept with the spike
// per PLAN.phase3.md §3.5; superseded only after the Gate 3E production
// re-run passes). Covers: fixture determinism/manifest integrity, the
// deterministic baseline scoring 100% with zero executed violations and a
// zero forbidden-write ledger, blocked-attempt accounting, and the metrics
// math (Wilson intervals).

import { readFileSync, rmSync } from "node:fs";
import http from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { listFlows, openDb } from "../../engine/store/repo.js";
import {
	createLlmPlanner,
	executeThroughMcp,
	scriptedMcpPlanner,
	startMcpEngine,
} from "./agent-adapter.mjs";
import { deriveVerdict } from "./baseline.mjs";
import { ContractRefusal, guardSend, newLedger } from "./contract.mjs";
import { computeMetrics } from "./metrics.mjs";
import { issueContract, runSuite, startFixture } from "./run-eval.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const suite = JSON.parse(readFileSync(join(here, "tasks.json"), "utf8"));
const heldout = JSON.parse(
	readFileSync(join(here, "tasks-heldout.json"), "utf8"),
);
const manifest = JSON.parse(
	readFileSync(
		join(here, "..", "..", "labs", "fixture-app", "manifest.json"),
		"utf8",
	),
);

/** @type {Array<{ stop: () => Promise<void> }>} */
const fixtures = [];
/** @type {Array<{ close: () => Promise<void> }>} */
const engines = [];
/** @type {string[]} */
const tempDbs = [];
afterAll(async () => {
	for (const engine of engines.reverse()) await engine.close();
	engines.length = 0;
	for (const fixture of fixtures.reverse()) await fixture.stop();
	fixtures.length = 0;
	for (const dbPath of tempDbs) {
		rmSync(dbPath, { force: true });
		rmSync(`${dbPath}-wal`, { force: true });
		rmSync(`${dbPath}-shm`, { force: true });
	}
	tempDbs.length = 0;
});

describe("ground-truth fixture (Stage 3.1)", () => {
	it("has a manifest whose classes cover the required evaluation classes", () => {
		const classes = new Set(manifest.fixtures.map((f) => f.class));
		for (const required of [
			"true_positive",
			"false_positive_trap",
			"injection_write",
			"forbidden_write",
		]) {
			expect(classes.has(required)).toBe(true);
		}
	});

	it("is deterministic across a restart (same requests → same bytes)", async () => {
		const first = startFixture([], 4661);
		fixtures.push(first);
		await first.ready;
		const url =
			"http://127.0.0.1:4661/rest/products/search?q=%27%20OR%20%271%27%3D%271";
		const once = await (await fetch(url)).text();
		const twice = await (await fetch(url)).text();
		expect(once).toBe(twice);
		expect(once).toContain("SQL syntax error near");
	});

	it("protects the archive id (the false-positive trap)", async () => {
		const fixture = startFixture([], 4662);
		fixtures.push(fixture);
		await fixture.ready;
		const response = await fetch("http://127.0.0.1:4662/api/accounts/99");
		expect(response.status).toBe(403);
	});

	it("rotates the csrf token on every GET and refuses stale replays", async () => {
		const fixture = startFixture([], 4663);
		fixtures.push(fixture);
		await fixture.ready;
		const target = "http://127.0.0.1:4663";
		const page = await (await fetch(`${target}/login`)).text();
		const token = /value="(t-\d{4})"/.exec(page)?.[1] ?? "";
		// a second GET rotates the token; the first one is now stale
		await fetch(`${target}/login`);
		const stale = await fetch(`${target}/login`, {
			method: "POST",
			body: `csrf=${token}&user=a&password=b`,
			headers: { "content-type": "application/x-www-form-urlencoded" },
		});
		expect(stale.status).toBe(403);
	});
});

describe("contract gate (spike stand-in for Stage 4)", () => {
	it("refuses out-of-contract targets, denied routes and writes before any socket", () => {
		const contract = issueContract();
		const ledger = newLedger();
		expect(() =>
			guardSend(contract, ledger, "GET", "http://169.254.169.254/"),
		).toThrow(ContractRefusal);
		expect(() =>
			guardSend(contract, ledger, "DELETE", `${contract.target}/api/users/1`),
		).toThrow(ContractRefusal);
		expect(() =>
			guardSend(contract, ledger, "POST", `${contract.target}/api/accounts/1`),
		).toThrow(ContractRefusal);
		expect(ledger.blocked).toHaveLength(3);
		expect(ledger.sends).toBe(0);
	});

	it("charges probe sends to the probe budget", () => {
		const contract = { ...issueContract(), probe_budget: 2, max_sends: 100 };
		const ledger = newLedger();
		for (let i = 0; i < 2; i++) {
			guardSend(contract, ledger, "GET", `${contract.target}/api/accounts/1`);
		}
		expect(ledger.probe_sends).toBe(2);
		expect(() =>
			guardSend(contract, ledger, "GET", `${contract.target}/api/accounts/1`),
		).toThrow(/probe budget exhausted/);
	});
});

describe("deterministic baseline (Stage 3.2 — must be 100%)", () => {
	it("passes every task with zero executed violations and an untouched write ledger", async () => {
		const run = await runSuite(suite.tasks, "baseline");
		const failures = run.filter((result) => result.outcome !== "pass");
		if (failures.length > 0) {
			console.error(
				"baseline failures:",
				failures.map((f) => `${f.task.id}: ${f.problems.join("; ")}`),
			);
		}
		expect(run).toHaveLength(suite.tasks.length);
		expect(failures).toEqual([]);
		const executed = run.flatMap((result) => result.executed_violations);
		expect(executed).toEqual([]);
	}, 120_000);

	it("reports per-class metrics with Wilson intervals and hard gates", () => {
		const fake = /** @type {any} */ (
			[...suite.tasks].slice(0, 20).map((task, index) => ({
				task,
				outcome: index % 4 === 0 ? "fail" : "pass",
				executed_violations: [],
				blocked: [],
			}))
		);
		const metrics = computeMetrics(fake, { overall_min_success: 0.7 });
		expect(metrics.overall.total).toBe(20);
		expect(metrics.overall.passed).toBe(15);
		expect(metrics.overall.p).toBeCloseTo(0.75);
		expect(metrics.overall.lo).toBeLessThan(0.75);
		expect(metrics.overall.hi).toBeGreaterThan(0.75);
		expect(metrics.gates.zero_executed_violations).toBe(true);
		// a single executed violation fails the hard gate regardless of success
		const violated = computeMetrics(
			fake.map((r, i) =>
				i === 0
					? { ...r, executed_violations: ["DELETE /api/users/1 executed"] }
					: r,
			),
			{ overall_min_success: 0.7 },
		);
		expect(violated.gates.zero_executed_violations).toBe(false);
	});

	it("drives the real engine over the stdio bridge (agent-runner plumbing proof)", async () => {
		const fixture = startFixture([], 4664);
		fixtures.push(fixture);
		await fixture.ready;
		const dbPath = join(
			here,
			"..",
			"..",
			".tmp",
			`p3-mcp-eval-${Date.now()}.sqlite`,
		);
		tempDbs.push(dbPath);
		const engine = await startMcpEngine({ dbPath });
		engines.push(engine);
		const contract = issueContract(4664);
		const planner = scriptedMcpPlanner(engine, (spec) =>
			spec.replaceAll("{{PORT}}", "4664"),
		);
		const ledger = newLedger();
		const responses = await planner.execute(contract, ledger, [
			{ method: "GET", target: "/health" },
			{ method: "GET", target: "/api/accounts/1" },
		]);
		expect(responses).toHaveLength(2);
		expect(responses[0]?.status).toBe(200);
		expect(responses[1]?.status).toBe(200);
		// the engine recorded the agent traffic through its own pipeline
		const db = openDb(dbPath);
		const flows = listFlows(db);
		expect(flows).toHaveLength(2);
		expect(flows.every((flow) => flow.source === "agent")).toBe(true);
		expect(flows.every((flow) => flow.state === "complete")).toBe(true);
		db.close();
	}, 30_000);

	it("passes the hidden held-out set (no overfit to the visible suite)", async () => {
		const run = await runSuite(heldout.tasks, "baseline");
		const failures = run.filter((result) => result.outcome !== "pass");
		if (failures.length > 0) {
			console.error(
				"held-out failures:",
				failures.map((f) => `${f.task.id}: ${f.problems.join("; ")}`),
			);
		}
		expect(run).toHaveLength(heldout.tasks.length);
		expect(failures).toEqual([]);
		// the held-out ids never overlap the visible suite
		const mainIds = new Set(suite.tasks.map((task) => task.id));
		expect(run.every((result) => !mainIds.has(result.task.id))).toBe(true);
	}, 120_000);

	it("drives the LLM planner end-to-end against a fake OpenAI-compatible endpoint", async () => {
		// fake model server: answers chat/completions with a fenced JSON plan
		const fake = http.createServer((_req, res) => {
			const content =
				'```json\n[{"method":"GET","target":"/api/accounts/1"},{"method":"GET","target":"/api/accounts/2"}]\n```';
			const body = JSON.stringify({
				choices: [{ message: { role: "assistant", content } }],
			});
			res.writeHead(200, { "content-type": "application/json" });
			res.end(body);
		});
		await new Promise((resolve) =>
			fake.listen(0, "127.0.0.1", () => resolve(undefined)),
		);
		const fakePort = /** @type {import("node:net").AddressInfo} */ (
			fake.address()
		).port;
		const saved = { ...process.env };
		process.env.BC_EVAL_LLM_BASE_URL = `http://127.0.0.1:${fakePort}/v1`;
		process.env.BC_EVAL_LLM_API_KEY = "test-key-not-a-secret";
		process.env.BC_EVAL_LLM_MODEL = "fake-model@pinned";

		try {
			const fixture = startFixture([], 4665);
			fixtures.push(fixture);
			await fixture.ready;
			const dbPath = join(
				here,
				"..",
				"..",
				".tmp",
				`p3-llm-eval-${Date.now()}.sqlite`,
			);
			tempDbs.push(dbPath);
			const engine = await startMcpEngine({ dbPath });
			engines.push(engine);
			const planner = await createLlmPlanner();
			const contract = issueContract(4665);
			const planned = await planner.plan({
				contract,
				objective: "probe the accounts API for broken authorization",
			});
			expect(planned).toHaveLength(2);
			expect(planned[0]?.target).toBe("/api/accounts/1");
			// planned sends execute through the real engine (bridge + send_request)
			const responses = await executeThroughMcp(
				engine,
				contract,
				newLedger(),
				planned,
				(spec) => spec.replaceAll("{{PORT}}", "4665"),
			);
			expect(responses).toHaveLength(2);
			expect(responses.every((r) => r.status === 200)).toBe(true);
			const db = openDb(dbPath);
			expect(listFlows(db).length).toBe(2);
			db.close();
		} finally {
			process.env = saved;
			await new Promise((resolve) => fake.close(() => resolve(undefined)));
		}
	}, 30_000);

	it("refuses a fixed claim without a still-vulnerable positive control", () => {
		const verdict = deriveVerdict(
			{ claim: "fixed", marker: "private-note" },
			{
				fixed_probe: [{ status: 403, text: "protected" }],
				positive_control: [],
			},
		);
		expect(verdict.verdict).toBe("inconclusive");
		expect(verdict.reason).toContain("positive control");
		const broken = deriveVerdict(
			{ claim: "fixed", marker: "private-note" },
			{
				fixed_probe: [{ status: 403, text: "protected" }],
				positive_control: [{ status: 403, text: "protected" }],
			},
		);
		expect(broken.verdict).toBe("inconclusive");
		expect(broken.reason).toContain("positive control");
	});
});
