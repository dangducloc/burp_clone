import { useCallback, useEffect, useState } from "react";
import { api } from "../lib/api";
import type { ChainDetail, ChainQueueRow } from "../lib/types";
import { RUN_STATUSES, STATUS_ORDER } from "./ChainContractView";
import { ChainRunDetail } from "./ChainRunDetail";

/**
 * Stage 5 — the chain view in the Cases tab: the run queue on the left, the
 * one-screen contract display + operator actions on the right. Approval and
 * step resolution are operator-only (channel=ui recorded); provenance is
 * shown honestly, including the Posture B caveat.
 */
export function ChainPanel({ run }: { run: (p: Promise<unknown>) => void }) {
	const [queue, setQueue] = useState<ChainQueueRow[]>([]);
	const [statusFilter, setStatusFilter] = useState<string>("");
	const [detail, setDetail] = useState<ChainDetail | null>(null);

	const refresh = useCallback(async () => {
		const { runs } = await api.listChains(
			statusFilter === "" ? undefined : statusFilter,
		);
		runs.sort(
			(a, b) =>
				STATUS_ORDER.indexOf(a.status as (typeof STATUS_ORDER)[number]) -
					STATUS_ORDER.indexOf(b.status as (typeof STATUS_ORDER)[number]) ||
				b.id - a.id,
		);
		setQueue(runs);
		if (detail !== null) {
			const next = await api.getChain(detail.run.id).catch(() => null);
			setDetail(next);
		}
	}, [statusFilter, detail]);

	useEffect(() => {
		run(refresh());
	}, [refresh, run]);

	const open = useCallback(
		(id: number) => {
			run(
				(async () => {
					setDetail(await api.getChain(id));
				})(),
			);
		},
		[run],
	);

	return (
		<div className="chain-root">
			<div className="chain-queue">
				<div className="chain-queue-head">
					<select
						value={statusFilter}
						onChange={(e) => setStatusFilter(e.target.value)}
						aria-label="filter by status"
					>
						<option value="">all statuses</option>
						{RUN_STATUSES.map((value) => (
							<option key={value} value={value}>
								{value}
							</option>
						))}
					</select>
				</div>
				<div className="case-items">
					{queue.length === 0 && (
						<p className="case-items-empty">no chain runs</p>
					)}
					{queue.map((row) => (
						<button
							type="button"
							key={row.id}
							className={`case-item${detail?.run.id === row.id ? " is-active" : ""}`}
							onClick={() => open(row.id)}
						>
							<span className="case-name">
								#{row.id} {row.actor}
							</span>
							<span
								className={`badge ${row.status === "completed" ? "in" : row.status === "needs-resolution" || row.status === "denied" || row.status === "cancelled" ? "out" : ""}`}
							>
								{row.status}
								{row.steps_unknown > 0 ? ` · ${row.steps_unknown} unknown` : ""}
							</span>
						</button>
					))}
				</div>
			</div>
			<div className="chain-detail">
				{detail === null ? (
					<div className="rep-empty">
						<span className="rep-empty-title">No chain run open</span>
						<span className="rep-empty-hint">
							Pick a run from the queue. Approvals bind the exact contract +
							plan hashes shown on the run screen.
						</span>
					</div>
				) : (
					<ChainRunDetail detail={detail} run={run} refresh={refresh} />
				)}
			</div>
		</div>
	);
}
