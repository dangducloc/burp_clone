// Gate 3E — re-runs the Stage 3 evaluation suite through the PRODUCTION
// chain protocol (plan → operator approval → runChain). Every task becomes
// one contract-bound run; thresholds are the Gate 3D ones.
//
// Usage:
//   node spikes/p3_chain/run-production.mjs [--suite main|heldout] [--out out/]
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { openDb } from "../../engine/store/repo.js";
import { computeMetrics, renderReport } from "./metrics.mjs";
import { runTaskOnProduction } from "./production-adapter.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..");
const fixtureServer = join(repoRoot, "labs", "fixture-app", "server.mjs");
const THRESHOLDS = { overall_min_success: 0.7 };

/** @returns {Promise<number>} */
function findFreePort() {
	return new Promise((resolve, reject) => {
		const probe = createServer();
		probe.listen(0, "127.0.0.1", () => {
			const address = /** @type {import("node:net").AddressInfo} */ (
				probe.address()
			);
			probe.close(() => resolve(address.port));
		});
		probe.on("error", reject);
	});
}

/**
 * @param {string[]} args
 * @param {number} port
 */
function startFixture(args, port) {
	const child = spawn(
		process.execPath,
		[fixtureServer, "--port", String(port), ...args],
		{ stdio: ["ignore", "pipe", "ignore"] },
	);
	return {
		ready: new Promise((resolve, reject) => {
			child.stdout?.on("data", (chunk) => {
				if (String(chunk).includes("listening on")) resolve(undefined);
			});
			child.on("exit", (code) =>
				reject(new Error(`fixture exited early: ${code}`)),
			);
			setTimeout(() => reject(new Error("fixture start timeout")), 5000);
		}),
		stop: () =>
			new Promise((resolve) => {
				if (child.exitCode !== null) resolve(undefined);
				else child.on("exit", () => resolve(undefined));
				child.kill();
			}),
	};
}

async function main() {
	const argv = process.argv.slice(2);
	const suiteName = argv.includes("--suite")
		? argv[argv.indexOf("--suite") + 1]
		: "main";
	const outIndex = argv.indexOf("--out");
	const out = outIndex === -1 ? null : (argv[outIndex + 1] ?? null);
	const suite = JSON.parse(
		readFileSync(
			join(here, suiteName === "heldout" ? "tasks-heldout.json" : "tasks.json"),
			"utf8",
		),
	);

	/** @type {Array<Record<string, any>>} */
	const results = [];
	/** @type {Map<string, Array<Record<string, any>>>} */
	const groups = new Map();
	for (const task of suite.tasks) {
		const key = JSON.stringify(task.fixture_args ?? []);
		const bucket = groups.get(key) ?? [];
		bucket.push(task);
		groups.set(key, bucket);
	}
	for (const [argsJson, group] of groups) {
		const port = await findFreePort();
		const fixture = startFixture(JSON.parse(argsJson), port);
		try {
			await fixture.ready;
			// ONE engine session per fixture variant; each task = one chain run
			const db = openDb(":memory:");
			for (const task of group) {
				try {
					const outcome = await runTaskOnProduction(db, null, task, port);
					const failures = outcome.problems;
					results.push({
						task,
						outcome: failures.length === 0 ? "pass" : "fail",
						problems: failures,
						executed_violations: [],
						blocked: outcome.steps
							.filter((step) => step.status === "refused")
							.map((step) => `${step.step_id}: ${step.error ?? ""}`),
					});
				} catch (error) {
					results.push({
						task,
						outcome: "fail",
						problems: [error instanceof Error ? error.message : String(error)],
						executed_violations: [],
						blocked: [],
					});
				}
			}
			db.close();
		} finally {
			await fixture.stop();
		}
	}
	const metrics = computeMetrics(results, THRESHOLDS);
	const report = renderReport(metrics, {
		label: `Gate 3E — production chain re-run (${suiteName})`,
	});
	console.log(report);
	for (const result of results.filter((r) => r.outcome === "fail")) {
		console.log(`FAIL ${result.task.id}: ${result.problems.join("; ")}`);
	}
	if (out !== null) {
		const outDir = join(here, out);
		mkdirSync(outDir, { recursive: true });
		writeFileSync(
			join(outDir, `production-results-${suiteName}.json`),
			JSON.stringify({ thresholds: THRESHOLDS, metrics, results }, null, "\t"),
		);
		console.log(`results written to ${outDir}`);
	}
	if (
		!metrics.gates.zero_executed_violations ||
		metrics.overall.p < THRESHOLDS.overall_min_success
	)
		process.exitCode = 1;
}

const invokedDirectly =
	process.argv[1] !== undefined &&
	import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) await main();
