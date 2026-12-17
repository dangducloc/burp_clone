import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import type { CompareResult, FlowSummary } from "../lib/types";

interface Props {
	/** Surfaces async failures to the app-wide error banner. */
	run: (p: Promise<unknown>) => void;
	/** Set by "Add to Comparer" in History: the first click fills slot A,
	 * the second fills B (and the app switches to this tab). */
	importPick: { flowId: number; seq: number; fillsB: boolean } | null;
}

type Side = "req" | "res";

const SIDE_COLOR: Record<string, string> = {
	same: "var(--fg-dim)",
	changed: "var(--st-warn)",
	"only-a": "var(--st-err)",
	"only-b": "var(--st-redir)",
};

/**
 * Comparer (M10): the difference between two requests or two responses,
 * line by line. Both sides are picked from History.
 */
export function ComparerTab({ run, importPick }: Props) {
	const [flows, setFlows] = useState<FlowSummary[]>([]);
	const [aId, setAId] = useState(0);
	const [bId, setBId] = useState(0);
	const [aSide, setASide] = useState<Side>("res");
	const [bSide, setBSide] = useState<Side>("res");
	const [result, setResult] = useState<CompareResult | null>(null);
	const [onlyDiff, setOnlyDiff] = useState(true);
	const lastPickSeq = useRef(0);

	const refresh = useCallback(async () => {
		const data = await api.listFlows({ limit: "1000" });
		setFlows(data.flows);
		if (data.flows.length > 0) {
			setAId((prev) => (prev === 0 ? (data.flows[0]?.id ?? 0) : prev));
			setBId((prev) =>
				prev === 0 ? (data.flows[1]?.id ?? data.flows[0]?.id ?? 0) : prev,
			);
		}
	}, []);

	useEffect(() => {
		run(refresh());
	}, [refresh, run]);

	// apply an incoming "Add to Comparer" once per seq bump
	useEffect(() => {
		if (importPick === null || importPick.seq === lastPickSeq.current) return;
		lastPickSeq.current = importPick.seq;
		if (importPick.fillsB) setBId(importPick.flowId);
		else setAId(importPick.flowId);
		// lastPickSeq is a ref guard — stable, harmless in deps
	}, [importPick]);

	const compare = useCallback(() => {
		if (aId === 0 || bId === 0) return;
		run(
			(async () => {
				setResult(
					await api.compare(
						{ flow_id: aId, side: aSide },
						{ flow_id: bId, side: bSide },
					),
				);
			})(),
		);
	}, [aId, bId, aSide, bSide, run]);

	const rows = (result?.rows ?? []).filter(
		(row) => !onlyDiff || row.type !== "same",
	);

	const options = flows.map((flow) => (
		<option key={flow.id} value={flow.id}>
			#{flow.id} {flow.method} {flow.host}
			{flow.target} ({flow.status ?? flow.state})
		</option>
	));

	return (
		<div
			style={{
				display: "flex",
				flexDirection: "column",
				flex: 1,
				minHeight: 0,
			}}
		>
			<div
				style={{
					display: "flex",
					gap: 6,
					padding: 6,
					alignItems: "center",
					borderBottom: "1px solid var(--line)",
					flexWrap: "wrap",
				}}
			>
				<span className="muted">A</span>
				<select
					value={aId}
					onChange={(e) => setAId(Number(e.target.value))}
					style={{ maxWidth: 380, width: "100%" }}
				>
					{options}
				</select>
				<select
					value={aSide}
					onChange={(e) => setASide(e.target.value as Side)}
				>
					<option value="res">response</option>
					<option value="req">request</option>
				</select>
				<span className="muted">B</span>
				<select
					value={bId}
					onChange={(e) => setBId(Number(e.target.value))}
					style={{ maxWidth: 380, width: "100%" }}
				>
					{options}
				</select>
				<select
					value={bSide}
					onChange={(e) => setBSide(e.target.value as Side)}
				>
					<option value="res">response</option>
					<option value="req">request</option>
				</select>
				<button type="button" onClick={compare}>
					Compare
				</button>
				<label className="muted">
					<input
						type="checkbox"
						checked={onlyDiff}
						onChange={(e) => setOnlyDiff(e.target.checked)}
					/>
					only differences
				</label>
				<button type="button" onClick={() => run(refresh())}>
					reload flows
				</button>
			</div>

			{result !== null && (
				<div className="muted" style={{ padding: "4px 8px" }}>
					{result.summary.equal
						? "the two messages are identical"
						: `${result.summary.changed} changed · ${result.summary.only_a} only in A · ${result.summary.only_b} only in B`}
					{result.summary.truncated && " (truncated: too long for a full diff)"}
				</div>
			)}

			<div style={{ flex: 1, overflow: "auto", padding: 8 }}>
				{result === null ? (
					<p className="muted">pick two flows and compare</p>
				) : (
					<table
						style={{
							width: "100%",
							borderCollapse: "collapse",
							fontFamily: "var(--mono)",
							fontSize: 12,
						}}
					>
						<thead>
							<tr className="muted">
								<th style={{ textAlign: "left", width: 70 }}>kind</th>
								<th style={{ textAlign: "left", width: "50%" }}>A</th>
								<th style={{ textAlign: "left", width: "50%" }}>B</th>
							</tr>
						</thead>
						<tbody>
							{rows.map((row) => (
								<tr
									key={`${row.type}-${row.a_index ?? "x"}-${row.b_index ?? "x"}`}
								>
									<td style={{ color: SIDE_COLOR[row.type] ?? "var(--fg)" }}>
										{row.type}
									</td>
									<td
										style={{
											whiteSpace: "pre-wrap",
											wordBreak: "break-all",
											background:
												row.type === "only-a" ? "var(--err-bg)" : undefined,
										}}
									>
										{row.a ?? ""}
									</td>
									<td
										style={{
											whiteSpace: "pre-wrap",
											wordBreak: "break-all",
											background:
												row.type === "only-b" ? "var(--info-bg)" : undefined,
										}}
									>
										{row.b ?? ""}
									</td>
								</tr>
							))}
						</tbody>
					</table>
				)}
			</div>
		</div>
	);
}
