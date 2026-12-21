import { useCallback, useEffect, useState } from "react";
import { api } from "../lib/api";
import type { ChainDetail } from "../lib/types";

/**
 * Stage 5 — the chain steps inside one case's timeline: the runs whose
 * recorded flows carry this case's evidence, shown compactly (run, status,
 * per-step outcome). The full contract/approval view lives in ChainPanel.
 */
export function CaseChainSection({
	caseId,
	run,
}: {
	caseId: number;
	run: (p: Promise<unknown>) => void;
}) {
	const [runs, setRuns] = useState<ChainDetail[]>([]);

	const refresh = useCallback(async () => {
		setRuns((await api.caseChains(caseId)).runs);
	}, [caseId]);

	useEffect(() => {
		run(refresh());
	}, [refresh, run]);

	if (runs.length === 0) return null;

	return (
		<>
			<div className="section-head">Chain steps</div>
			<ul className="case-timeline">
				{runs.map((detail) => (
					<li key={detail.run.id} className="case-ev">
						<span className="case-ev-time">
							{new Date(detail.run.created_ms).toLocaleTimeString()}
						</span>
						<span className="role-chip proof">chain</span>
						<span className="case-ev-line">
							run #{detail.run.id} [{detail.run.status}] actor{" "}
							{detail.run.actor} —{" "}
							{detail.steps
								.map(
									(step) =>
										`${step.step_id}:${step.status}${
											step.flow_id !== null ? ` (#${step.flow_id})` : ""
										}`,
								)
								.join(", ")}
						</span>
					</li>
				))}
			</ul>
		</>
	);
}
