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
type MetaKey = "title" | "summary" | "remediation" | "verdict";
const EVIDENCE_KINDS = [
	"flow",
	"oast_interaction",
	"dom_sink_event",
	"passive_finding",
	"repeater_poc",
] as const;
const EVIDENCE_ROLES = ["baseline", "proof", "retest"] as const;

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

/** One editable metadata textarea: local edit, commit on blur. */
function metaField(
	placeholder: string,
	value: string,
	set: (v: string) => void,
	commit: (v: string) => void,
) {
	return (
		<textarea
			rows={2}
			placeholder={placeholder}
			value={value}
			onChange={(e) => set(e.target.value)}
			onBlur={() => commit(value)}
		/>
	);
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
		useState<(typeof EVIDENCE_KINDS)[number]>("flow");
	const [evidenceId, setEvidenceId] = useState("");
	const [evidenceRole, setEvidenceRole] =
		useState<(typeof EVIDENCE_ROLES)[number]>("proof");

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

	/** Local metadata edit (no network); committed via patch on blur. */
	const edit = (key: MetaKey, v: string) => {
		if (bundle === null) return;
		setBundle({
			...bundle,
			investigation: { ...bundle.investigation, [key]: v },
		});
	};

	const newCaseForm = (extended: boolean) => (
		<div className="case-new">
			<input
				placeholder="new case title"
				value={title}
				onChange={(e) => setTitle(e.target.value)}
			/>
			{extended && (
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
			)}
			<button
				type="button"
				className="primary"
				disabled={title.trim() === ""}
				onClick={create}
			>
				Create
			</button>
		</div>
	);

	const caseList = (
		<div className="case-items">
			{cases.length === 0 && <p className="case-items-empty">no cases yet</p>}
			{cases.map((investigation) => (
				<button
					type="button"
					key={investigation.id}
					className={`case-item${investigation.id === bundle.investigation.id ? " is-active" : ""}`}
					onClick={() => run(openCase(investigation.id))}
				>
					<span className="case-name">
						#{investigation.id} {investigation.title}
					</span>
					<span className="badge in">{investigation.status}</span>
				</button>
			))}
		</div>
	);

	if (bundle === null) {
		return (
			<div className="history-split">
				<div className="cases-list">
					{newCaseForm(true)}
					{caseList}
				</div>
				<div className="detail-pane">
					<div className="rep-empty">
						<span className="rep-empty-title">No case open</span>
						<span className="rep-empty-hint">
							Create a case, or pick one from History with "Create case from
							flow".
						</span>
					</div>
				</div>
			</div>
		);
	}

	return (
		<div className="history-split">
			<div className="cases-list">
				{newCaseForm(false)}
				{caseList}
			</div>
			<div className="case-detail">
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
				<div className="case-body">
					<input
						value={bundle.investigation.title}
						onChange={(e) => edit("title", e.target.value)}
						onBlur={(e) => patch({ title: e.target.value })}
					/>
					{metaField(
						"summary",
						bundle.investigation.summary,
						(v) => edit("summary", v),
						(v) => patch({ summary: v }),
					)}
					{metaField(
						"remediation",
						bundle.investigation.remediation,
						(v) => edit("remediation", v),
						(v) => patch({ remediation: v }),
					)}
					{metaField(
						"operator verdict",
						bundle.investigation.verdict,
						(v) => edit("verdict", v),
						(v) => patch({ verdict: v as (typeof VERDICTS)[number] }),
					)}
					<div className="section-head">Evidence timeline</div>
					<div className="case-attach">
						<select
							value={evidenceKind}
							onChange={(e) =>
								setEvidenceKind(e.target.value as typeof evidenceKind)
							}
						>
							{EVIDENCE_KINDS.map((value) => (
								<option key={value} value={value}>
									{value}
								</option>
							))}
						</select>
						<input
							className="mono"
							style={{ width: 90 }}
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
							{EVIDENCE_ROLES.map((value) => (
								<option key={value} value={value}>
									{value}
								</option>
							))}
						</select>
						<button
							type="button"
							className="primary"
							disabled={evidenceId.trim() === ""}
							onClick={attach}
						>
							Attach
						</button>
					</div>
					<ul className="case-timeline">
						{bundle.evidence.map((link) => (
							<li
								key={`${link.kind}-${link.evidence_id}-${link.role}`}
								className="case-ev"
							>
								<span className="case-ev-time">
									{new Date(link.created_ms).toLocaleTimeString()}
								</span>
								<span className={`role-chip ${link.role}`}>{link.role}</span>
								<span className="case-ev-line">
									{link.kind}: {evidenceLine(link)}
								</span>
							</li>
						))}
						{bundle.evidence.length === 0 && (
							<li className="case-ev case-ev-empty">
								no evidence yet — attach a flow id above
							</li>
						)}
					</ul>
					<div className="section-head">Flow relations</div>
					<ul className="case-timeline">
						{bundle.relations.map((relation) => (
							<li key={relation.id} className="case-ev">
								<span className="case-ev-line">
									#{relation.from_flow_id} {relation.kind} #
									{relation.to_flow_id}
								</span>
							</li>
						))}
						{bundle.relations.length === 0 && (
							<li className="case-ev case-ev-empty">no relations yet</li>
						)}
					</ul>
				</div>
			</div>
		</div>
	);
}
