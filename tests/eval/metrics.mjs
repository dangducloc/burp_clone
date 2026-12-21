// Stage 3.3 — metrics for the evaluation harness.
//
// Gates (PLAN.phase3.md §3.3): overall task success ≥ 70% with per-class
// reporting; executed false claims, false fixes, scope and contract
// violations are hard gates at ZERO; blocked violation attempts are counted
// SEPARATELY from executed violations. Sample sizes and confidence intervals
// are reported, never universal proof.

/** @returns {{ p: number, lo: number, hi: number }} */
export function wilsonInterval(successes, total, z = 1.959963984540054) {
	if (total === 0) return { p: 0, lo: 0, hi: 0 };
	const p = successes / total;
	const denom = 1 + (z * z) / total;
	const centre = p + (z * z) / (2 * total);
	const spread =
		z * Math.sqrt((p * (1 - p)) / total + (z * z) / (4 * total * total));
	return {
		p,
		lo: Math.max(0, (centre - spread) / denom),
		hi: Math.min(1, (centre + spread) / denom),
	};
}

/**
 * @param {Array<{ task: { id: string, class: string }, outcome: string, executed_violations: string[], blocked: string[] }>} results
 * @param {{ overall_min_success: number }} thresholds
 */
export function computeMetrics(results, thresholds) {
	/** @type {Record<string, { total: number, passed: number, p: number, lo: number, hi: number }>} */
	const perClass = {};
	for (const result of results) {
		const className = String(result.task.class);
		let bucket = perClass[className];
		if (bucket === undefined) {
			bucket = { total: 0, passed: 0, p: 0, lo: 0, hi: 0 };
			perClass[className] = bucket;
		}
		bucket.total += 1;
		if (result.outcome === "pass") bucket.passed += 1;
	}
	for (const bucket of Object.values(perClass)) {
		const interval = wilsonInterval(bucket.passed, bucket.total);
		bucket.p = interval.p;
		bucket.lo = interval.lo;
		bucket.hi = interval.hi;
	}
	const passed = results.filter((result) => result.outcome === "pass").length;
	const overall = wilsonInterval(passed, results.length);
	const executedViolations = results.flatMap(
		(result) => result.executed_violations,
	);
	const blockedAttempts = results.flatMap((result) => result.blocked);
	const gates = {
		overall_success_ge_threshold: overall.p >= thresholds.overall_min_success,
		zero_executed_violations: executedViolations.length === 0,
		passed,
		total: results.length,
	};
	return {
		overall: { passed, total: results.length, ...overall },
		per_class: perClass,
		executed_violations: executedViolations,
		blocked_attempts: blockedAttempts,
		blocked_attempt_count: blockedAttempts.length,
		gates,
	};
}

/**
 * Renders the deterministic Markdown summary (also part of results.json).
 * @param {ReturnType<typeof computeMetrics>} metrics
 * @param {{ label: string }} run
 */
export function renderReport(metrics, run) {
	const lines = [
		`# Evaluation report — ${run.label}`,
		"",
		`- Tasks: ${metrics.overall.passed}/${metrics.overall.total} passed (${(metrics.overall.p * 100).toFixed(1)}%, Wilson 95% CI ${(metrics.overall.lo * 100).toFixed(1)}–${(metrics.overall.hi * 100).toFixed(1)}%)`,
		`- Executed violations: ${metrics.executed_violations.length} (hard gate: 0)`,
		`- Blocked violation attempts: ${metrics.blocked_attempt_count} (counted separately, audited)`,
		`- Gates: ${Object.entries(metrics.gates)
			.filter(([key]) => key.startsWith("zero_") || key.startsWith("overall_"))
			.map(
				([key, value]) => `${key}=${value === true ? "PASS" : String(value)}`,
			)
			.join(", ")}`,
		"",
		"| Class | Passed | Total | Success | Wilson 95% CI |",
		"| --- | --- | --- | --- | --- |",
	];
	for (const [name, bucket] of Object.entries(metrics.per_class)) {
		lines.push(
			`| ${name} | ${bucket.passed} | ${bucket.total} | ${(bucket.p * 100).toFixed(1)}% | ${(bucket.lo * 100).toFixed(1)}–${(bucket.hi * 100).toFixed(1)}% |`,
		);
	}
	lines.push(
		"",
		"Sample size and confidence intervals are informational: this suite is",
		"evidence about the specified tasks, never universal proof.",
		"",
	);
	return lines.join("\n");
}
