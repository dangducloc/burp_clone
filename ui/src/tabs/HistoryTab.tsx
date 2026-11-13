import { useCallback, useEffect, useRef, useState } from "react";
import { ExportDialog, ExportMenu } from "../components/ExportMenu";
import { HtmlFrame } from "../components/HtmlView";
import { HttpView } from "../components/HttpView";
import { WsMessages } from "../components/WsMessages";
import { api } from "../lib/api";
import { hostInScope, useScopeRules } from "../lib/hooks";
import { b64ToText, pretty } from "../lib/text";
import type {
	BrowserEvent,
	FlowDetail,
	FlowRow,
	HistoryFilters,
} from "../lib/types";

const ROW_H = 24;

/** Status column color: 2xx green, 3xx muted, 4xx orange, 5xx red. */
function statusColor(flow: FlowRow): string {
	if (flow.state === "error" || flow.state === "aborted") return "var(--red)";
	if (flow.status === null) return "var(--text2)";
	if (flow.status < 300) return "var(--green)";
	if (flow.status < 400) return "var(--text2)";
	if (flow.status < 500) return "var(--orange)";
	return "var(--red)";
}

/**
 * The History view: virtualized flow list + the request/response inspector.
 * Owns all history state (filters, selection, viewer mode); refreshes when
 * `flowEvent` bumps (live WS events, scope pruning, clear).
 */
export function HistoryTab({
	run,
	filters,
	flowEvent,
	wsEvent,
	sendToRepeater,
	addToComparer,
	sendToChat,
	sendToScanner,
}: {
	run: (p: Promise<unknown>) => void;
	filters: HistoryFilters;
	flowEvent: { seq: number; kind?: string; id?: number };
	wsEvent: { seq: number; flowId: number };
	sendToRepeater: (flow: FlowDetail) => void;
	addToComparer: (flowId: number) => void;
	sendToChat: (flowId: number) => void;
	sendToScanner: (flowId: number) => void;
}) {
	const [flows, setFlows] = useState<FlowRow[]>([]);
	const [total, setTotal] = useState(0);
	const [selected, setSelected] = useState<FlowDetail | null>(null);
	const [wsCount, setWsCount] = useState(0);
	const [view, setView] = useState<"pretty" | "raw" | "render">("pretty");
	const [renderMeta, setRenderMeta] = useState<{
		renderable: boolean;
		kind: "html" | "image" | null;
	} | null>(null);
	const [showEsc, setShowEsc] = useState(false);
	const [reqBody, setReqBody] = useState<string | null>(null);
	const [resBody, setResBody] = useState<string | null>(null);
	const [reqDecoded, setReqDecoded] = useState<string | null>(null);
	const [resDecoded, setResDecoded] = useState<string | null>(null);
	const [selectedBrowserEvent, setSelectedBrowserEvent] =
		useState<BrowserEvent | null>(null);
	const [scrollTop, setScrollTop] = useState(0);
	const scopeRules = useScopeRules();
	// the export dialog: generated script + copy/download (null = closed)
	const [exported, setExported] = useState<{
		code: string;
		format: "curl" | "python";
		id: number;
	} | null>(null);
	const listRef = useRef<HTMLDivElement>(null);

	const refresh = useCallback(async () => {
		const params: Record<string, string> = { limit: "10000" };
		if (filters.q) params.q = filters.q;
		if (filters.source) params.source = filters.source;
		if (filters.inScope) params.in_scope = filters.inScope;
		const data = await api.listFlows(params);
		setFlows(data.flows);
		setTotal(data.total);
	}, [filters]);

	const openFlow = useCallback(async (id: number) => {
		const { flow, ws_count } = await api.getFlow(id);
		setSelected(flow);
		setWsCount(ws_count ?? 0);
		// a new flow starts in the text view — render is opt-in per flow
		setView("pretty");
		// M7 correlation: the browser event (tab + initiator + confidence)
		// is recorded when the flow is inserted; absent when no browser
		// session was attached or the pair never matched
		setSelectedBrowserEvent(null);
		try {
			const { events } = await api.browserEvents({ flow_id: id });
			setSelectedBrowserEvent(
				events.find((e) => e.kind === "correlation") ?? null,
			);
		} catch {
			// engine without browser endpoints wired — no tab context
		}
	}, []);

	const selectedIdRef = useRef<number | null>(null);
	useEffect(() => {
		selectedIdRef.current = selected?.id ?? null;
	}, [selected]);

	useEffect(() => {
		run(refresh());
	}, [refresh, run]);

	// live events and scope pruning land here: refresh the list, and when a
	// selected flow finishes, pull its final state (status, body, timing)
	useEffect(() => {
		if (flowEvent.seq === 0) return;
		run(refresh());
		if (flowEvent.kind === "done" && flowEvent.id === selectedIdRef.current) {
			run(openFlow(flowEvent.id));
		}
	}, [flowEvent, refresh, openFlow, run]);

	/** Escapes regex metacharacters so a plain hostname becomes an exact rule. */
	const escapeRegex = useCallback((text: string) => {
		return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	}, []);

	/** "Add host to scope" from the flow detail: creates an include rule for
	 * the exact host (skipping duplicates) and marks the flow the user acted
	 * on as in-scope. */
	const addHostToScope = useCallback(
		async (host: string, flowId: number) => {
			const hostRegex = `^${escapeRegex(host)}$`;
			const { rules } = await api.listScope();
			const exists = rules.some(
				(r) => r.host_regex === hostRegex && r.kind === "include",
			);
			if (!exists) {
				await api.addScope({
					kind: "include",
					host_regex: hostRegex,
					note: `from flow #${flowId}`,
				});
			}
			await api.patchFlow(flowId, { in_scope: true });
			const { flow } = await api.getFlow(flowId);
			setSelected(flow);
			run(refresh());
		},
		[refresh, escapeRegex, run],
	);

	const visibleCount =
		Math.ceil((listRef.current?.clientHeight ?? 600) / ROW_H) + 10;
	const start = Math.max(0, Math.floor(scrollTop / ROW_H) - 5);
	const slice = flows.slice(start, start + visibleCount);

	const reqHead = selected ? b64ToText(selected.req_head_b64) : "";
	const resHead = selected?.res_head_b64
		? b64ToText(selected.res_head_b64)
		: "";

	// both panes fetch independently: raw body for the wire view, decoded
	// (chunked framing + content-encoding undone) preferred when it arrives
	useEffect(() => {
		setReqBody(null);
		setResBody(null);
		setReqDecoded(null);
		setResDecoded(null);
		if (!selected) return;
		if (selected.req_body_len > 0) {
			run(api.getBody(selected.id, "req").then(setReqBody));
			run(api.getBodyDecoded(selected.id, "req").then(setReqDecoded));
		}
		if (selected.res_body_len > 0) {
			run(api.getBody(selected.id, "res").then(setResBody));
			run(api.getBodyDecoded(selected.id, "res").then(setResDecoded));
		}
	}, [selected, run]);

	// what the engine thinks of the response body when the render view opens
	useEffect(() => {
		setRenderMeta(null);
		if (view !== "render" || !selected) return;
		run(api.renderMeta(selected.id, "res").then(setRenderMeta));
	}, [view, selected, run]);

	/** One pane's body: decoded (pretty JSON) or raw, or a placeholder. */
	function paneBody(
		raw: string | null,
		decoded: string | null,
		contentType: string | undefined,
	): string {
		if (view === "pretty" && decoded !== null) {
			if ((contentType ?? "").includes("json")) return pretty(decoded);
			return decoded;
		}
		if (raw === null) return "(no body)";
		return raw;
	}

	// the Render view is always offered for a response with a body — the
	// engine decides whether it is previewable (html or image), so flows
	// recorded before content types were stored work exactly like new ones
	const renderable = selected !== null && selected.res_body_len > 0;

	const reqShown = paneBody(
		reqBody,
		reqDecoded,
		selected?.req_content_type ?? undefined,
	);
	const resShown = paneBody(
		resBody,
		resDecoded,
		selected?.res_content_type ?? undefined,
	);

	return (
		<div className="history-split">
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
					onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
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
							const inScope = hostInScope(scopeRules, flow.host);
							const cls = [
								"flow-row",
								selected?.id === flow.id ? "is-selected" : "",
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
									onClick={() => run(openFlow(flow.id))}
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
						onClick={() => {
							if (
								!window.confirm(
									`delete all ${total} flows? this cannot be undone`,
								)
							) {
								return;
							}
							run(
								(async () => {
									const { deleted } = await api.clearFlows();
									setSelected(null);
									setSelectedBrowserEvent(null);
									await refresh();
									return deleted;
								})(),
							);
						}}
						title="delete every flow in history"
					>
						clear
					</button>
				</div>
			</div>

			<div className="detail-split">
				{selected === null ? (
					<div className="detail-pane">
						<div
							className="pane-head"
							title={
								selectedBrowserEvent !== null
									? `tab ${selectedBrowserEvent.tab_id ?? "?"} · ${selectedBrowserEvent.resource_type ?? "?"} · confidence ${selectedBrowserEvent.confidence} (browser context, M7)`
									: undefined
							}
						>
							Request
						</div>
						<div className="pane-body muted">select a flow to inspect</div>
					</div>
				) : (
					<>
						<div className="detail-pane">
							<div className="pane-head">
								Request
								<span className="detail-actions">
									<span className="mono-cell muted">
										{selected.req_body_len}B
									</span>
									<button
										type="button"
										onClick={() => sendToRepeater(selected)}
										title="send this request to Repeater"
									>
										+ Repeater
									</button>
									<button
										type="button"
										onClick={() => addToComparer(selected.id)}
										title="add this request to Comparer"
									>
										+ Comparer
									</button>
									<button
										type="button"
										onClick={() => sendToChat(selected.id)}
										title="pin this flow as context for the next chat question"
									>
										+ Chat
									</button>
									<button
										type="button"
										onClick={() => sendToScanner(selected.id)}
										title="plan an active scan of this request's parameters"
									>
										+ Scan
									</button>
									<ExportMenu
										flowId={selected.id}
										run={run}
										onDone={(code, format) =>
											setExported({ code, format, id: selected.id })
										}
									/>
								</span>
							</div>
							<div className="pane-body">
								<pre>
									<HttpView
										head={reqHead}
										body={reqShown === "(no body)" ? null : reqShown}
										showEsc={showEsc}
									/>
								</pre>
							</div>
						</div>
						<div className="detail-pane">
							<div className="pane-head">
								Response
								<span className="detail-actions">
									<span
										className="mono-cell"
										style={{ color: statusColor(selected) }}
									>
										{selected.status ?? selected.state}
									</span>
									{selected.in_scope === 1 ? (
										<span className="badge in">in scope</span>
									) : (
										<button
											type="button"
											onClick={() =>
												run(addHostToScope(selected.host, selected.id))
											}
										>
											+ scope
										</button>
									)}
									<button
										type="button"
										onClick={() =>
											setView(view === "pretty" ? "raw" : "pretty")
										}
									>
										{view === "pretty" ? "pretty" : "raw"}
									</button>
									{renderable && (
										<button
											type="button"
											className={view === "render" ? "is-active" : undefined}
											onClick={() =>
												setView(view === "render" ? "pretty" : "render")
											}
											title="render the response in a sandboxed frame (no scripts)"
										>
											render
										</button>
									)}
									<button
										type="button"
										onClick={() => setShowEsc(!showEsc)}
										title="show \\r, \\n and other control characters"
									>
										{showEsc ? "\\r\\n" : "\\r\\n"}
									</button>
								</span>
							</div>
							<div className="pane-body">
								{view === "render" && renderable ? (
									renderMeta === null ? (
										<span className="muted">loading preview-</span>
									) : renderMeta.renderable ? (
										<HtmlFrame src={api.renderUrl(selected.id, "res")} />
									) : (
										<span className="muted">
											response is not renderable (html and images only)
										</span>
									)
								) : (
									<pre>
										<HttpView
											head={resHead || "(no response head yet)"}
											body={resShown === "(no body)" ? null : resShown}
											showEsc={showEsc}
										/>
									</pre>
								)}
								{/* the frames of an upgraded socket (backlog: WS history) */}
								<WsMessages
									flowId={selected.id}
									count={wsCount}
									liveSeq={wsEvent.flowId === selected.id ? wsEvent.seq : 0}
								/>
							</div>
						</div>
					</>
				)}
			</div>
			{exported !== null && (
				<ExportDialog
					code={exported.code}
					format={exported.format}
					flowLabel={`#${exported.id}`}
					onClose={() => setExported(null)}
				/>
			)}
		</div>
	);
}
