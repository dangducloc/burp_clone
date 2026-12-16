import { useRef, useState } from "react";
import { ROW_H, statusColor } from "../lib/flowDisplay";
import type { FlowSummary } from "../lib/types";

/**
 * The virtualized flow list (left column of History). Owns only its scroll
 * position; flow data and selection come from the parent. Scope styling uses
 * the engine's stored verdict, including host and path rules (ADR-9).
 * Extracted from HistoryTab so no file crosses the 400-line rule.
 */
export function HistoryList({
	flows,
	total,
	selectedId,
	onSelect,
	onClear,
	onLoadMore,
	canLoadMore = false,
}: {
	flows: FlowSummary[];
	total: number;
	selectedId: number | null;
	onSelect: (id: number) => void;
	onClear: () => void;
	onLoadMore?: () => void;
	canLoadMore?: boolean;
}) {
	const [scrollTop, setScrollTop] = useState(0);
	const listRef = useRef<HTMLDivElement>(null);

	const visibleCount =
		Math.ceil((listRef.current?.clientHeight ?? 600) / ROW_H) + 10;
	const start = Math.max(0, Math.floor(scrollTop / ROW_H) - 5);
	const slice = flows.slice(start, start + visibleCount);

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
				className="flow-table"
				ref={listRef}
				onScroll={(e) => {
					setScrollTop(e.currentTarget.scrollTop);
					const nearEnd =
						e.currentTarget.scrollTop + e.currentTarget.clientHeight >=
						e.currentTarget.scrollHeight - ROW_H * 10;
					if (nearEnd && canLoadMore) onLoadMore?.();
				}}
			>
				<div className="flow-head" aria-hidden="true">
					<span />
					<span>#</span>
					<span>Method</span>
					<span>Host</span>
					<span>Path</span>
					<span>Status</span>
					<span>Length</span>
				</div>
				<div
					className="flow-rows"
					style={{ height: flows.length * ROW_H, position: "relative" }}
				>
					{slice.map((flow, i) => {
						const inScope = flow.in_scope === 1;
						const cls = [
							"flow-row",
							selectedId === flow.id ? "is-selected" : "",
							inScope ? "" : "is-out",
						]
							.filter(Boolean)
							.join(" ");
						return (
							<button
								type="button"
								key={flow.id}
								className={cls}
								style={{ top: (start + i) * ROW_H }}
								onClick={() => onSelect(flow.id)}
								title={`${flow.source} - ${flow.method} ${flow.scheme}://${flow.host}${flow.target}`}
							>
								<span
									className={inScope ? "scope-dot" : "scope-dot out"}
									aria-hidden="true"
								/>
								<span className="mono-cell">{flow.id}</span>
								<span
									className={
										flow.method === "GET"
											? "method get"
											: flow.method === "POST"
												? "method post"
												: "method"
									}
								>
									{flow.method}
								</span>
								<span
									style={{
										overflow: "hidden",
										textOverflow: "ellipsis",
										whiteSpace: "nowrap",
									}}
								>
									{flow.host}
								</span>
								<span className="path-cell">
									{/* muted host prefix, only revealed by CSS when the
									 * Host column is hidden at narrow widths */}
									<span className="path-host">{flow.host}</span>
									{flow.target}
								</span>
								<span
									className="mono-cell"
									style={{ color: statusColor(flow) }}
								>
									{flow.status ?? flow.state}
								</span>
								<span className="mono-cell">
									{flow.res_body_len > 0
										? `${Math.max(1, Math.round(flow.res_body_len / 1024))}k`
										: "-"}
								</span>
							</button>
						);
					})}
				</div>
			</div>
			<div className="flow-list-foot">
				{total} flows
				<button
					type="button"
					onClick={onClear}
					title="delete every flow in history"
				>
					clear
				</button>
			</div>
		</div>
	);
}
