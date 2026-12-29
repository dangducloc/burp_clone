import { useCallback, useEffect, useRef, useState } from "react";
import { ExportDialog, ExportMenu } from "../components/ExportMenu";
import { FidelityBadge } from "../components/FidelityBadge";
import { HtmlFrame } from "../components/HtmlView";
import { HttpView } from "../components/HttpView";
import { WsMessages } from "../components/WsMessages";
import { api } from "../lib/api";
import { causeHint, paneBody, statusColor } from "../lib/flowDisplay";
import { useHistoryPages } from "../lib/historyPages";
import { b64ToText } from "../lib/text";
import type { BrowserEvent, FlowDetail, HistoryFilters } from "../lib/types";
import { HistoryList } from "./HistoryList";

/**
 * The History view: virtualized flow list (../tabs/HistoryList) + the
 * request/response inspector. Owns all history state (filters, selection,
 * viewer mode); refreshes when `flowEvent` bumps (live WS events, scope
 * pruning, clear).
 */
export function HistoryTab({
	run,
	filters,
	flowEvent,
	wsEvent,
	sendToRepeater,
	sendToWsRepeater,
	addToComparer,
	openCases,
}: {
	run: (p: Promise<unknown>) => void;
	filters: HistoryFilters;
	flowEvent: { seq: number; doneIds: number[] };
	wsEvent: { seq: number; flowId: number };
	sendToRepeater: (flow: FlowDetail) => void;
	sendToWsRepeater: (flow: FlowDetail) => void;
	addToComparer: (flowId: number) => void;
	openCases: (caseId?: number) => void;
}) {
	const { flows, total, canLoadMore, refresh, loadMore } =
		useHistoryPages(filters);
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
	// the export dialog: generated script + copy/download (null = closed)
	const [exported, setExported] = useState<{
		code: string;
		format: "curl" | "python";
		id: number;
	} | null>(null);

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
		if (
			selectedIdRef.current !== null &&
			flowEvent.doneIds.includes(selectedIdRef.current)
		) {
			run(openFlow(selectedIdRef.current));
		}
	}, [flowEvent, refresh, openFlow, run]);

	/** Escapes regex metacharacters so a plain hostname becomes an exact rule. */
	const escapeRegex = useCallback((text: string) => {
		return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	}, []);

	/** "Add host to scope" from the flow detail: creates an include rule for
	 * the exact host (skipping duplicates) and marks the flow the user acted
	 * on as in-scope. */
	const createCaseFromFlow = useCallback(async () => {
		if (selected === null) return;
		const title = window.prompt(
			"Case title",
			`${selected.method} ${selected.target}`,
		);
		if (title === null || title.trim() === "") return;
		const bundle = await api.createCase({
			title: title.trim(),
			severity: "medium",
			baseline_flow_id: selected.id,
		});
		openCases(bundle.investigation.id);
	}, [selected, openCases]);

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

	/** Deletes every flow after a confirmation (the list footer's clear). */
	const clearAll = useCallback(() => {
		if (!window.confirm(`delete all ${total} flows? this cannot be undone`)) {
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
	}, [total, refresh, run]);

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

	// the Render view is always offered for a response with a body — the
	// engine decides whether it is previewable (html or image), so flows
	// recorded before content types were stored work exactly like new ones
	const renderable = selected !== null && selected.res_body_len > 0;

	const reqShown = paneBody(
		view,
		reqBody,
		reqDecoded,
		selected?.req_content_type ?? undefined,
	);
	const resShown = paneBody(
		view,
		resBody,
		resDecoded,
		selected?.res_content_type ?? undefined,
	);

	return (
		<div className="history-split">
			<HistoryList
				flows={flows}
				total={total}
				selectedId={selected?.id ?? null}
				onSelect={(id) => run(openFlow(id))}
				onClear={clearAll}
				onLoadMore={() => run(loadMore())}
				canLoadMore={canLoadMore}
			/>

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
									{selected.status === 101 && (
										<button
											type="button"
											onClick={() => sendToWsRepeater(selected)}
											title="open a WS Repeater session from this upgrade"
										>
											+ WS
										</button>
									)}
									<button
										type="button"
										onClick={() => addToComparer(selected.id)}
										title="add this request to Comparer"
									>
										+ Comparer
									</button>
									<button
										type="button"
										onClick={() => run(createCaseFromFlow())}
										title="create a Case File from this flow"
									>
										+ Case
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
									{selected.state === "error" && selected.cause !== null ? (
										<span
											className="badge"
											title={causeHint(selected.cause)}
											style={{ color: "var(--red)" }}
										>
											{selected.cause}
										</span>
									) : null}
									<FidelityBadge fidelity={selected.fidelity} />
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
