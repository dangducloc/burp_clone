import { useCallback, useEffect, useRef, useState } from "react";
import { ExportDialog, ExportMenu } from "../components/ExportMenu";
import { HtmlFrame } from "../components/HtmlView";
import { HttpView } from "../components/HttpView";
import { api } from "../lib/api";
import { b64ToText, pretty } from "../lib/text";
import type {
	BrowserEvent,
	FlowDetail,
	FlowRow,
	HistoryFilters,
} from "../lib/types";

const ROW_H = 26;

function statusColor(flow: FlowRow): string {
	if (flow.state === "error" || flow.state === "aborted")
		return "var(--st-err)";
	if (flow.status === null) return "var(--st-idle)";
	if (flow.status < 300) return "var(--st-ok)";
	if (flow.status < 400) return "var(--st-redir)";
	if (flow.status < 500) return "var(--st-warn)";
	return "var(--st-err)";
}

/** Tool traffic gets a colored left edge + badge in History so repeater /
 * intruder / macro requests stand out from browsed proxy traffic. */
const SOURCE_COLORS: Record<string, string> = {
	repeater: "var(--src-repeater)",
	intruder: "var(--src-intruder)",
	macro: "var(--src-macro)",
	import: "var(--src-import)",
};

function sourceColor(source: string): string {
	return SOURCE_COLORS[source] ?? "var(--st-idle)";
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
	sendToRepeater,
	addToComparer,
}: {
	run: (p: Promise<unknown>) => void;
	filters: HistoryFilters;
	flowEvent: { seq: number; kind?: string; id?: number };
	sendToRepeater: (flow: FlowDetail) => void;
	addToComparer: (flowId: number) => void;
}) {
	const [flows, setFlows] = useState<FlowRow[]>([]);
	const [total, setTotal] = useState(0);
	const [selected, setSelected] = useState<FlowDetail | null>(null);
	const [side, setSide] = useState<"req" | "res">("res");
	const [view, setView] = useState<"pretty" | "raw" | "render">("pretty");
	const [renderMeta, setRenderMeta] = useState<{
		renderable: boolean;
		kind: "html" | "image" | null;
	} | null>(null);
	const [showEsc, setShowEsc] = useState(false);
	const [bodyText, setBodyText] = useState<string | null>(null);
	const [decodedText, setDecodedText] = useState<string | null>(null);
	const [selectedBrowserEvent, setSelectedBrowserEvent] =
		useState<BrowserEvent | null>(null);
	const [scrollTop, setScrollTop] = useState(0);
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
		const { flow } = await api.getFlow(id);
		setSelected(flow);
		setSide(flow.status === null ? "req" : "res");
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

	useEffect(() => {
		if (!selected) {
			setBodyText(null);
			return;
		}
		// skip the body endpoint for 0-length sides (avoids 404 console noise)
		if (side === "req" && selected.req_body_len === 0) {
			setBodyText(null);
			return;
		}
		if (side === "res" && selected.res_body_len === 0) {
			setBodyText(null);
			return;
		}
		run(api.getBody(selected.id, side).then(setBodyText));
		setDecodedText(null);
	}, [selected, side, run]);

	// the decoded view: the engine undoes chunked framing + content-encoding,
	// so gzip/brotli bodies are readable (the raw views stay byte-faithful) —
	// always fetched, shown when it arrives
	useEffect(() => {
		setDecodedText(null);
		if (!selected) return;
		if (side === "req" && selected.req_body_len === 0) return;
		if (side === "res" && selected.res_body_len === 0) return;
		run(api.getBodyDecoded(selected.id, side).then(setDecodedText));
	}, [selected, side, run]);

	// what the engine thinks of the response body when the render view opens
	useEffect(() => {
		setRenderMeta(null);
		if (view !== "render" || !selected || side !== "res") return;
		run(api.renderMeta(selected.id, "res").then(setRenderMeta));
	}, [view, selected, side, run]);

	function shownBody(): string {
		if (bodyText === null) return "(no body)";
		if (
			view === "pretty" &&
			(selected?.res_content_type ?? "").includes("json")
		) {
			return pretty(bodyText);
		}
		if (
			view === "pretty" &&
			(selected?.req_content_type ?? "").includes("json") &&
			side === "req"
		) {
			return pretty(bodyText);
		}
		return bodyText;
	}

	// the Render view is always offered for a response with a body — the
	// engine decides whether it is previewable (html or image), so flows
	// recorded before content types were stored work exactly like new ones
	const renderable =
		selected !== null && side === "res" && selected.res_body_len > 0;

	const shownText = decodedText;

	return (
		<div className="history-split">
			<div className="flow-list-pane">
				<div
					className="flow-list"
					ref={listRef}
					onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
				>
					<div style={{ height: flows.length * ROW_H, position: "relative" }}>
						{slice.map((flow, i) => (
							// biome-ignore lint/a11y/useSemanticElements: a real <button> here would pull push-button styling and focus rings into every virtualized row
							<div
								role="button"
								tabIndex={0}
								key={flow.id}
								className="flow-row"
								onClick={() => run(openFlow(flow.id))}
								onKeyDown={(e) => {
									if (e.key === "Enter" || e.key === " ") {
										e.preventDefault();
										run(openFlow(flow.id));
									}
								}}
								style={{
									top: (start + i) * ROW_H,
									height: ROW_H,
									background:
										selected?.id === flow.id ? "var(--sel)" : undefined,
									borderLeft:
										flow.source === "proxy"
											? "none"
											: `3px solid ${sourceColor(flow.source)}`,
								}}
							>
								<span className="muted" style={{ width: 44 }}>
									{flow.id}
								</span>
								<span style={{ width: 64, color: "var(--method)" }}>
									{flow.method}
								</span>
								<span style={{ width: 44, color: statusColor(flow) }}>
									{flow.status ?? flow.state}
								</span>
								<span
									style={{
										flex: 1,
										overflow: "hidden",
										textOverflow: "ellipsis",
										whiteSpace: "nowrap",
									}}
								>
									{flow.scheme}://{flow.host}
									{flow.port === 80 || flow.port === 443 ? "" : `:${flow.port}`}
									{flow.target}
								</span>
								{flow.in_scope === 0 && <span className="badge out">out</span>}
								{flow.fidelity === "reconstructed" && (
									<span className="badge out">har</span>
								)}
								{flow.source !== "proxy" && (
									<span
										className="badge"
										style={{
											color: sourceColor(flow.source),
											border: `1px solid ${sourceColor(flow.source)}`,
										}}
										title={flow.source}
									>
										{flow.source === "repeater"
											? "rep"
											: flow.source.slice(0, 4)}
									</span>
								)}
							</div>
						))}
					</div>
				</div>
				<div className="flow-list-foot muted">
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
			<div className="detail-pane">
				{selected === null ? (
					<p className="muted" style={{ padding: 12 }}>
						select a flow to inspect
					</p>
				) : (
					<>
						<div className="detail-head">
							<strong style={{ color: "var(--method)" }}>
								{selected.method}
							</strong>{" "}
							{selected.scheme}://{selected.host}
							{selected.port === 80 || selected.port === 443
								? ""
								: `:${selected.port}`}
							{selected.target}
							<span style={{ marginLeft: 8, color: statusColor(selected) }}>
								{selected.status ?? selected.state}
							</span>
							{selected.error !== null && (
								<span className="badge err">{selected.error}</span>
							)}
							<span className="muted" style={{ marginLeft: 8 }}>
								{selected.duration_ms ?? "?"}ms · req {selected.req_body_len}B ·
								res {selected.res_body_len}B
								{selected.res_body_truncated === 1 ? " (truncated)" : ""}
							</span>
							<span className="detail-actions">
								{selected.in_scope === 1 ? (
									<span className="badge in">in scope</span>
								) : (
									<button
										type="button"
										onClick={() =>
											run(addHostToScope(selected.host, selected.id))
										}
									>
										+ host to scope
									</button>
								)}
								<button type="button" onClick={() => sendToRepeater(selected)}>
									Send to Repeater
								</button>
								<button
									type="button"
									onClick={() => addToComparer(selected.id)}
								>
									Add to Comparer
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
						{selected.tls_info !== null && (
							<div className="muted" style={{ padding: "4px 8px" }}>
								tls: {selected.tls_info}
							</div>
						)}
						{selectedBrowserEvent !== null && (
							<div className="muted" style={{ padding: "4px 8px" }}>
								tab: {selectedBrowserEvent.tab_id ?? "?"} ·{" "}
								{selectedBrowserEvent.resource_type ?? "?"} · confidence{" "}
								{selectedBrowserEvent.confidence} (browser context, M7)
							</div>
						)}
						<div className="view-bar">
							<button type="button" onClick={() => setSide("req")}>
								Request
							</button>
							<button type="button" onClick={() => setSide("res")}>
								Response
							</button>
							<button
								type="button"
								onClick={() => setView(view === "pretty" ? "raw" : "pretty")}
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
								{showEsc ? "\\r\\n on" : "\\r\\n"}
							</button>
						</div>
						{renderable && view === "render" ? (
							renderMeta === null ? (
								<p className="muted" style={{ padding: 12 }}>
									loading preview…
								</p>
							) : renderMeta.renderable ? (
								<HtmlFrame src={api.renderUrl(selected.id, "res")} />
							) : (
								<p className="muted" style={{ padding: 12 }}>
									response is not renderable (html and images only)
								</p>
							)
						) : (
							<div className="body-pane">
								<HttpView
									head={
										side === "req"
											? reqHead
											: resHead || "(no response head yet)"
									}
									body={
										shownText === null
											? shownBody()
											: shownText === "(no body)"
												? null
												: shownText
									}
									showEsc={showEsc}
								/>
							</div>
						)}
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
