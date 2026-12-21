import { useState } from "react";
import { api } from "../lib/api";
import type { CaseBundle, CaseVerdict } from "../lib/types";

const VERDICT_TARGETS = [
	"draft",
	"confirmed",
	"inconclusive",
	"fixed",
	"changed",
] as const;

/**
 * Current conclusion + operator override (Stage 2.1): the override is audited
 * and labelled operator — it is never shown as rule-derived. A stale flag
 * means the verdict's evidence flows were deleted (Stage 2.5 invalidation).
 */
export function CaseVerdictBlock({
	bundle,
	run,
	onApplied,
}: {
	bundle: CaseBundle;
	run: (p: Promise<unknown>) => void;
	onApplied: (next: CaseBundle) => void;
}) {
	const [overrideVerdict, setOverrideVerdict] =
		useState<(typeof VERDICT_TARGETS)[number]>("inconclusive");
	const [overrideReason, setOverrideReason] = useState("");

	const apply = () => {
		const caseId = bundle.investigation.id;
		run(
			(async () => {
				await api.setCaseVerdict(caseId, {
					verdict: overrideVerdict as CaseVerdict,
					reason:
						overrideReason.trim() === "" ? undefined : overrideReason.trim(),
				});
				setOverrideReason("");
				onApplied(await api.getCase(caseId));
			})(),
		);
	};

	return (
		<div className="verdict-block">
			<div className="verdict-current">
				{bundle.verdict === null ? (
					<span className="verdict-none">no verdict recorded</span>
				) : bundle.verdict.legacy === true ? (
					<span className="verdict-none">
						legacy “{String(bundle.verdict.verdict)}” — unverified, never
						rule-derived
					</span>
				) : (
					<>
						<span className="badge in">{String(bundle.verdict.verdict)}</span>
						<span className="verdict-source">
							{bundle.verdict.verdict_source === "rule"
								? `rule ${String(bundle.verdict.rule_id)}@${String(bundle.verdict.rule_version)}`
								: `operator override${bundle.verdict.verified_by ? ` by ${String(bundle.verdict.verified_by)}` : ""}`}
						</span>
						{bundle.verdict.stale === true && (
							<span className="verdict-stale">
								INVALIDATED — evidence deleted
							</span>
						)}
						{String(bundle.verdict.verdict_reason ?? "") !== "" && (
							<span className="verdict-reason">
								{String(bundle.verdict.verdict_reason)}
							</span>
						)}
					</>
				)}
			</div>
			<div className="verdict-override">
				<select
					value={overrideVerdict}
					onChange={(e) =>
						setOverrideVerdict(
							e.target.value as (typeof VERDICT_TARGETS)[number],
						)
					}
				>
					{VERDICT_TARGETS.map((value) => (
						<option key={value} value={value}>
							{value}
						</option>
					))}
				</select>
				<input
					placeholder="override reason (required for confirmed/fixed)"
					value={overrideReason}
					onChange={(e) => setOverrideReason(e.target.value)}
				/>
				<button type="button" onClick={apply}>
					Override
				</button>
			</div>
		</div>
	);
}
