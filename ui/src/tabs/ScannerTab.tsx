import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import { api } from "../lib/api";
import type {
	ScanFinding,
	ScanJob,
	ScanPlan,
	ScanSeverity,
} from "../lib/types";

/**
 * The active scanner (post-MVP backlog).
 *
 * The two-step shape of the engine API is visible here on purpose: the tab
 * previews the plan (which sends nothing) and only then offers "Start scan
 * (N requests)". The button is the user's confirmation, and the hash it
 * carries is what the engine checks — a plan that changed in between is
 * refused rather than run.
 */

/** The catalogue is mirrored for display; the engine is the authority. */
const CHECKS: { id: string; title: string; note: string }[] = [
	{
		id: "xss-reflect",
		title: "Reflection (XSS)",
		note: "a token with quotes and angle brackets comes back unescaped",
	},
	{
		id: "sqli-error",
		title: "SQL error",
		note: "a quote makes the server leak a database error",
	},
	{
		id: "open-redirect",
		title: "Open redirect",
		note: "a 3xx points at a marker host that never resolves",
	},
	{
		id: "path-traversal",
		title: "Path traversal",
		note: "dot-dot reads a well-known file from outside the root",
	},
];

const SEVERITY_ORDER: Record<ScanSeverity, number> = {
	high: 0,
	medium: 1,
	low: 2,
};

interface Props {
	/** Surfaces async failures to the app-wide error banner. */
	run: (p: Promise<unknown>) => void;
	/** The flow to scan, set by History's "+ Scan". */
	flowId: number | null;
	/** Bumped when the engine reports scanner progress. */
	version: number;
}

export function ScannerTab({ run, flowId, version }: Props) {
	const [checkIds, setCheckIds] = useState<string[]>(CHECKS.map((c) => c.id));
	const [budget, setBudget] = useState("200");
	const [plan, setPlan] = useState<ScanPlan | null>(null);
	const [selectedPoints, setSelectedPoints] = useState<string[] | null>(null);
	const [scans, setScans] = useState<ScanJob[]>([]);
	const [activeId, setActiveId] = useState<number | null>(null);
	const [findings, setFindings] = useState<ScanFinding[]>([]);
	const [severity, setSeverity] = useState<ScanSeverity | null>(null);
	const [openFinding, setOpenFinding] = useState<number | null>(null);
	const [error, setError] = useState<string | null>(null);

	const refreshScans = useCallback(async () => {
		const data = await api.listScans();
		setScans(data.scans);
	}, []);

	// the run list follows the scan while it runs: `version` bumps on every
	// progress event from the engine, so the chip shows completed/total and the
	// final state without polling
	useEffect(() => {
		void version;
		run(refreshScans());
	}, [refreshScans, run, version]);

	// staging another flow invalidates the previous preview
	useEffect(() => {
		void flowId; // the dependency is the trigger: only the reset matters
		setPlan(null);
		setSelectedPoints(null);
	}, [flowId]);

	const activeScan = useMemo(
		() => scans.find((s) => s.id === activeId) ?? null,
		[scans, activeId],
	);

	// the findings of the selected scan; `version` re-reads while it runs
	useEffect(() => {
		if (activeId === null) {
			setFindings([]);
			return;
		}
		void version;
		run(
			api
				.scanFindings(activeId, severity ?? undefined)
				.then((data) => setFindings(data.findings)),
		);
	}, [activeId, severity, version, run]);

	const preview = useCallback(() => {
		if (flowId === null) return;
		setError(null);
		run(
			api
				.scannerPlan({ flow_id: flowId, checks: checkIds })
				.then((data) => {
					setPlan(data.plan);
					setSelectedPoints(data.plan.points.map((p) => p.id));
				})
				.catch((err: unknown) => setError(String(err))),
		);
	}, [flowId, checkIds, run]);

	const start = useCallback(() => {
		if (flowId === null || plan === null) return;
		setError(null);
		run(
			api
				.startScan({
					flow_id: flowId,
					checks: plan.checks,
					points: selectedPoints ?? undefined,
					max_requests: Number(budget) || 200,
					confirm_hash: plan.hash,
					config: { concurrency: 4 },
				})
				.then((data) => {
					if (data.scan !== null) setActiveId(data.scan.id);
					return refreshScans();
				})
				.catch((err: unknown) => setError(String(err))),
		);
	}, [flowId, plan, selectedPoints, budget, run, refreshScans]);

	const visibleFindings = useMemo(
		() =>
			[...findings].sort(
				(a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity],
			),
		[findings],
	);

	return (
		<div className="scan-root">
			<div className="scan-form">
				<div className="scan-head">
					Scan a flow
					<span className="muted">
						{flowId === null
							? "pick a flow in History and press + Scan"
							: `flow #${flowId}`}
					</span>
				</div>

				<div className="scan-checks">
					{CHECKS.map((check) => (
						<label key={check.id} className="scan-check" title={check.note}>
							<input
								type="checkbox"
								checked={checkIds.includes(check.id)}
								onChange={(e) =>
									setCheckIds((prev) =>
										e.target.checked
											? [...prev, check.id]
											: prev.filter((id) => id !== check.id),
									)
								}
							/>
							<span>{check.title}</span>
						</label>
					))}
				</div>

				<div className="scan-row">
					<label className="scan-field" htmlFor="scan-budget">
						request budget
						<input
							id="scan-budget"
							type="number"
							min={1}
							max={5000}
							value={budget}
							onChange={(e) => setBudget(e.target.value)}
						/>
					</label>
					<button
						type="button"
						onClick={preview}
						disabled={flowId === null || checkIds.length === 0}
					>
						Preview plan
					</button>
				</div>

				{error !== null && <div className="scan-error">{error}</div>}

				{plan !== null && (
					<div className="scan-plan">
						<div className="scan-plan-line">
							<b>{plan.total + plan.baseline} requests</b> &rarr;{" "}
							{plan.target.method} {plan.target.scheme}://
							{plan.target.host}:{plan.target.port}
							{plan.target.target}
						</div>
						<div className="scan-plan-points">
							{plan.points.map((point) => (
								<label key={point.id} className="scan-point">
									<input
										type="checkbox"
										checked={selectedPoints?.includes(point.id) ?? false}
										onChange={(e) =>
											setSelectedPoints((prev) => {
												const base = prev ?? [];
												return e.target.checked
													? [...base, point.id]
													: base.filter((id) => id !== point.id);
											})
										}
									/>
									<span className="mono-cell">{point.id}</span>
									<span className="muted scan-point-value">
										= {point.original}
									</span>
								</label>
							))}
						</div>
						<button
							type="button"
							className="scan-start"
							onClick={start}
							disabled={(selectedPoints?.length ?? 0) === 0}
						>
							Start scan ({plan.total + plan.baseline} requests, confirmed)
						</button>
						<div className="scan-hash mono-cell" title="confirmed plan hash">
							{plan.hash.slice(0, 16)}…
						</div>
					</div>
				)}
			</div>

			<div className="scan-runs">
				<div className="scan-head">
					Scans
					<span className="muted">{scans.length}</span>
				</div>
				<div className="scan-run-list">
					{scans.length === 0 && <div className="muted">no scans yet</div>}
					{scans.map((scan) => (
						<button
							key={scan.id}
							type="button"
							className={`scan-run${scan.id === activeId ? " is-active" : ""}`}
							onClick={() => setActiveId(scan.id)}
						>
							<span className="mono-cell">#{scan.id}</span>
							<span className={`scan-state ${scan.state}`}>{scan.state}</span>
							<span className="scan-run-target">
								{scan.host}
								{scan.target}
							</span>
							<span className="muted">
								{scan.completed}/{scan.total}
							</span>
							{scan.finding_count > 0 && (
								<span className="badge in">{scan.finding_count}</span>
							)}
						</button>
					))}
				</div>
			</div>

			<div className="scan-findings">
				<div className="scan-head">
					Findings
					<span className="detail-actions">
						{(["high", "medium", "low"] as ScanSeverity[]).map((level) => (
							<button
								key={level}
								type="button"
								className={severity === level ? "is-active" : ""}
								onClick={() => setSeverity(severity === level ? null : level)}
							>
								{level}
							</button>
						))}
						<span className="muted">{visibleFindings.length}</span>
					</span>
				</div>
				{activeScan?.error != null && (
					<div className="scan-error">{activeScan.error}</div>
				)}
				{visibleFindings.length === 0 ? (
					<div className="muted">
						{activeId === null
							? "select a scan"
							: activeScan?.state === "running"
								? "scanning…"
								: "no findings"}
					</div>
				) : (
					<table className="scan-table">
						<thead>
							<tr>
								<th>severity</th>
								<th>check</th>
								<th>point</th>
								<th>payload</th>
								<th>flow</th>
							</tr>
						</thead>
						<tbody>
							{visibleFindings.map((finding) => (
								<Fragment key={finding.id}>
									<tr
										onClick={() =>
											setOpenFinding(
												openFinding === finding.id ? null : finding.id,
											)
										}
									>
										<td>
											<span className={`sev ${finding.severity}`}>
												{finding.severity}
											</span>
										</td>
										<td>{finding.check_id}</td>
										<td className="mono-cell">{finding.point}</td>
										<td className="mono-cell">{finding.payload}</td>
										<td className="mono-cell">
											{finding.flow_id === null ? "-" : `#${finding.flow_id}`}
										</td>
									</tr>
									{openFinding === finding.id && (
										<tr>
											<td colSpan={5}>
												<div className="scan-evidence">
													<b>{finding.title}</b>
													<pre>{finding.evidence}</pre>
												</div>
											</td>
										</tr>
									)}
								</Fragment>
							))}
						</tbody>
					</table>
				)}
			</div>
		</div>
	);
}
