import { useCallback, useEffect, useState } from "react";
import { api } from "../lib/api";
import type { CaseBundle } from "../lib/types";

const SEVERITIES = ["info", "low", "medium", "high", "critical"] as const;
const STATUSES = [
	"draft",
	"confirmed",
	"retested",
	"fixed",
	"reopened",
] as const;
const VERDICTS = ["fixed", "vulnerable", "inconclusive"] as const;

/** Renders scalar evidence metadata without raw bodies or credential headers. */
function evidenceLine(link: CaseBundle["evidence"][number]): string {
	const evidence = link.evidence ?? {};
	if (link.kind === "flow") {
		return `#${evidence.id ?? link.evidence_id} ${evidence.method ?? ""} ${evidence.scheme ?? ""}://${evidence.host ?? ""}${evidence.target ?? ""} (${evidence.status ?? evidence.state ?? "?"})`;
	}
	if (link.kind === "oast_interaction") {
		return `#${evidence.id ?? link.evidence_id} ${evidence.method ?? ""} ${evidence.path ?? ""} (${evidence.body_len ?? 0} B)`;
	}
	if (link.kind === "dom_sink_event") {
		return `#${evidence.id ?? link.evidence_id} ${evidence.sink ?? ""} on ${evidence.target ?? ""} — ${evidence.page_url ?? ""}`;
	}
	if (link.kind === "passive_finding") {
		return `#${evidence.id ?? link.evidence_id} ${evidence.severity ?? ""} ${evidence.title ?? ""} (${evidence.check_id ?? ""})`;
	}
	return `#${evidence.id ?? link.evidence_id} ${evidence.name ?? ""} ${evidence.method ?? ""} ${evidence.target ?? ""}`;
}

/**
 * The Case Files vertical slice: investigation list, editable metadata,
 * evidence timeline, explicit retest comparison, and deterministic export.
 */
export function CasesTab({
	run,
	focus,
}: {
	run: (p: Promise<unknown>) => void;
	focus?: { id: number; seq: number } | null;
}) {
	const [cases, setCases] = useState<CaseBundle["investigation"][]>([]);
	const [bundle, setBundle] = useState<CaseBundle | null>(null);
	const [title, setTitle] = useState("");
	const [summary, setSummary] = useState("");
	const [severity, setSeverity] =
		useState<(typeof SEVERITIES)[number]>("medium");
	const [evidenceKind, setEvidenceKind] =
		useState<NonNullable<CaseBundle["evidence"][number]["kind"]>>("flow");
	const [evidenceId, setEvidenceId] = useState("");
	const [evidenceRole, setEvidenceRole] =
		useState<NonNullable<CaseBundle["evidence"][number]["role"]>>("proof");

	const refresh = useCallback(async () => {
		const { cases: rows } = await api.listCases();
		setCases(rows);
		if (bundle === null && rows.length > 0)
			setBundle(await api.getCase(rows[0].id));
	}, [bundle]);

	const openCase = useCallback(async (id: number) => {
		setBundle(await api.getCase(id));
	}, []);

	useEffect(() => {
		run(refresh());
	}, [refresh, run]);

	// Opening a case from History can arrive while the list is still loading.
	useEffect(() => {
		if (
			focus === undefined ||
			focus === null ||
			focus.id === bundle?.investigation.id
		)
			return;
		run(openCase(focus.id));
	}, [focus, bundle?.investigation.id, openCase, run]);

	const create = useCallback(() => {
		if (title.trim() === "") return;
		run(
			(async () => {
				await api.createCase({ title: title.trim(), summary, severity });
				setTitle("");
				setSummary("");
				await refresh();
			})(),
		);
	}, [title, summary, severity, refresh, run]);

	const patch = useCallback(
		(next: Partial<CaseBundle["investigation"]>) => {
			if (bundle === null) return;
			run(
				(async () => {
					setBundle(await api.updateCase(bundle.investigation.id, next));
					await refresh();
				})(),
			);
		},
		[bundle, refresh, run],
	);

	const attach = useCallback(() => {
		const id = Number(evidenceId);
		if (bundle === null || !Number.isInteger(id) || id <= 0) return;
		run(
			(async () => {
				setBundle(
					await api.attachCaseEvidence(bundle.investigation.id, {
						kind: evidenceKind,
						evidence_id: id,
						role: evidenceRole,
					}),
				);
				setEvidenceId("");
			})(),
		);
	}, [bundle, evidenceKind, evidenceId, evidenceRole, run]);

	const exportCase = useCallback(() => {
		if (bundle === null) return;
		run(
			(async () => {
				const markdown = await api.caseMarkdown(bundle.investigation.id);
				const url = URL.createObjectURL(
					new Blob([markdown], { type: "text/markdown" }),
				);
				const anchor = document.createElement("a");
				anchor.href = url;
				anchor.download = `case-${bundle.investigation.id}.md`;
				anchor.click();
				URL.revokeObjectURL(url);
			})(),
		);
	}, [bundle, run]);

	if (bundle === null) {
		return (
			<div className="history-split">
				<div style={{ padding: 16, width: 360 }}>
					<h3>New case</h3>
					<input
						className="search"
						placeholder="title"
						value={title}
						onChange={(e) => setTitle(e.target.value)}
					/>
					<textarea
						className="search"
						rows={4}
						placeholder="summary"
						value={summary}
						onChange={(e) => setSummary(e.target.value)}
					/>
					<select
						value={severity}
						onChange={(e) => setSeverity(e.target.value as typeof severity)}
					>
						{SEVERITIES.map((value) => (
							<option key={value} value={value}>
								{value}
							</option>
						))}
					</select>
					<button type="button" onClick={create} disabled={title.trim() === ""}>
						Create case
					</button>
				</div>
				<div className="detail-pane">
					<div className="pane-body muted">select or create a case</div>
				</div>
			</div>
		);
	}

	return (
		<div className="history-split">
			<div
				style={{
					display: "flex",
					flexDirection: "column",
					minWidth: 280,
					borderRight: "1px solid var(--line)",
				}}
			>
				<div style={{ padding: 8, borderBottom: "1px solid var(--line)" }}>
					<input
						className="search"
						placeholder="new case title"
						value={title}
						onChange={(e) => setTitle(e.target.value)}
					/>
					<button type="button" onClick={create} disabled={title.trim() === ""}>
						Create
					</button>
				</div>
				{cases.map((investigation) => (
					<button
						type="button"
						key={investigation.id}
						className={
							investigation.id === bundle.investigation.id
								? "flow-row is-selected"
								: "flow-row"
						}
						style={{
							position: "static",
							height: "auto",
							padding: 8,
							textAlign: "left",
						}}
						onClick={() => run(openCase(investigation.id))}
					>
						<span>
							#{investigation.id} {investigation.title}
						</span>
						<span className="badge in">{investigation.status}</span>
					</button>
				))}
			</div>
			<div
				style={{
					display: "flex",
					flexDirection: "column",
					flex: 1,
					minWidth: 0,
				}}
			>
				<div className="pane-head">
					<span>Case #{bundle.investigation.id}</span>
					<span className="detail-actions">
						<select
							value={bundle.investigation.severity}
							onChange={(e) =>
								patch({
									severity: e.target
										.value as CaseBundle["investigation"]["severity"],
								})
							}
						>
							{SEVERITIES.map((value) => (
								<option key={value} value={value}>
									{value}
								</option>
							))}
						</select>
						<select
							value={bundle.investigation.status}
							onChange={(e) =>
								patch({
									status: e.target
										.value as CaseBundle["investigation"]["status"],
								})
							}
						>
							{STATUSES.map((value) => (
								<option key={value} value={value}>
									{value}
								</option>
							))}
						</select>
						<button type="button" onClick={exportCase}>
							Export
						</button>
					</span>
				</div>
				<div className="pane-body" style={{ gap: 8, overflow: "auto" }}>
					<input
						className="search"
						value={bundle.investigation.title}
						onChange={(e) =>
							setBundle({
								...bundle,
								investigation: {
									...bundle.investigation,
									title: e.target.value,
								},
							})
						}
						onBlur={(e) => patch({ title: e.target.value })}
					/>
					<textarea
						className="search"
						rows={2}
						placeholder="summary"
						value={bundle.investigation.summary}
						onChange={(e) =>
							setBundle({
								...bundle,
								investigation: {
									...bundle.investigation,
									summary: e.target.value,
								},
							})
						}
						onBlur={(e) => patch({ summary: e.target.value })}
					/>
					<textarea
						className="search"
						rows={2}
						placeholder="remediation"
						value={bundle.investigation.remediation}
						onChange={(e) =>
							setBundle({
								...bundle,
								investigation: {
									...bundle.investigation,
									remediation: e.target.value,
								},
							})
						}
						onBlur={(e) => patch({ remediation: e.target.value })}
					/>
					<textarea
						className="search"
						rows={2}
						placeholder="operator verdict"
						value={bundle.investigation.verdict}
						onChange={(e) =>
							setBundle({
								...bundle,
								investigation: {
									...bundle.investigation,
									verdict: e.target.value,
								},
							})
						}
						onBlur={(e) =>
							patch({ verdict: e.target.value as (typeof VERDICTS)[number] })
						}
					/>
					<h4>Evidence timeline</h4>
					<div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
						<select
							value={evidenceKind}
							onChange={(e) =>
								setEvidenceKind(e.target.value as typeof evidenceKind)
							}
						>
							{[
								"flow",
								"oast_interaction",
								"dom_sink_event",
								"passive_finding",
								"repeater_poc",
							].map((value) => (
								<option key={value} value={value}>
									{value}
								</option>
							))}
						</select>
						<input
							className="search mono-cell"
							style={{ width: 110 }}
							placeholder="id"
							value={evidenceId}
							onChange={(e) => setEvidenceId(e.target.value)}
						/>
						<select
							value={evidenceRole}
							onChange={(e) =>
								setEvidenceRole(e.target.value as typeof evidenceRole)
							}
						>
							{["baseline", "proof", "retest"].map((value) => (
								<option key={value} value={value}>
									{value}
								</option>
							))}
						</select>
						<button type="button" onClick={attach}>
							Attach
						</button>
					</div>
					<ul>
						{bundle.evidence.map((link) => (
							<li key={`${link.kind}-${link.evidence_id}-${link.role}`}>
								{new Date(link.created_ms).toLocaleTimeString()} ·{" "}
								<strong>{link.role}</strong> · {link.kind}: {evidenceLine(link)}
							</li>
						))}
					</ul>
					<h4>Flow relations</h4>
					<ul>
						{bundle.relations.map((relation) => (
							<li key={relation.id}>
								#{relation.from_flow_id} {relation.kind} #{relation.to_flow_id}
							</li>
						))}
					</ul>
				</div>
			</div>
		</div>
	);
}
