import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "./api";
import { BrowserTab } from "./BrowserTab";
import { ComparerTab } from "./ComparerTab";
import { DecoderTab } from "./DecoderTab";
import { HtmlFrame } from "./HtmlView";
import { HttpView } from "./HttpView";
import { InterceptTab } from "./InterceptTab";
import { IntruderTab } from "./IntruderTab";
import { MacrosTab } from "./MacrosTab";
import { RepeaterTab } from "./RepeaterTab";
import { RulesTab } from "./RulesTab";
import { SitemapTab } from "./SitemapTab";
import type { BrowserEvent, FlowDetail, FlowRow, ScopeRule } from "./types";

const ROW_H = 26;

function statusColor(flow: FlowRow): string {
	if (flow.state === "error" || flow.state === "aborted") return "#ff7b72";
	if (flow.status === null) return "#8b949e";
	if (flow.status < 300) return "#7ee787";
	if (flow.status < 400) return "#79c0ff";
	if (flow.status < 500) return "#ffa657";
	return "#ff7b72";
}

function b64ToText(b64: string): string {
	try {
		return decodeURIComponent(escape(atob(b64)));
	} catch {
		return atob(b64);
	}
}

function pretty(text: string): string {
	try {
		return JSON.stringify(JSON.parse(text), null, 2);
	} catch {
		return text;
	}
}

interface Filters {
	q: string;
	source: string;
	inScope: string;
}

export function App() {
	const [flows, setFlows] = useState<FlowRow[]>([]);
	const [total, setTotal] = useState(0);
	const [filters, setFilters] = useState<Filters>({
		q: "",
		source: "",
		inScope: "",
	});
	const [selected, setSelected] = useState<FlowDetail | null>(null);
	const [side, setSide] = useState<"req" | "res">("res");
	const [view, setView] = useState<"pretty" | "raw" | "render">("pretty");
	const [renderMeta, setRenderMeta] = useState<{
		renderable: boolean;
		kind: "html" | "image" | null;
	} | null>(null);
	const [showEsc, setShowEsc] = useState(false);
	const [bodyText, setBodyText] = useState<string | null>(null);
	const [tab, setTab] = useState<
		| "history"
		| "scope"
		| "rules"
		| "intercept"
		| "repeater"
		| "intruder"
		| "decoder"
		| "browser"
		| "macros"
		| "sitemap"
		| "comparer"
	>("history");
	const [selectedBrowserEvent, setSelectedBrowserEvent] =
		useState<BrowserEvent | null>(null);
	const [rules, setRules] = useState<ScopeRule[]>([]);
	const [scopeKind, setScopeKind] = useState<"include" | "exclude">("include");
	const [scopeRegex, setScopeRegex] = useState("");
	const [repeaterImport, setRepeaterImport] = useState<{
		text: string;
		seq: number;
		name?: string;
		scheme?: "http" | "https";
		port?: number;
	} | null>(null);
	const [comparerImport, setComparerImport] = useState<{
		flowId: number;
		seq: number;
		fillsB: boolean;
	} | null>(null);
	const [live, setLive] = useState(false);
	const [err, setErr] = useState<string | null>(null);
	const [interceptVersion, setInterceptVersion] = useState(0);
	const [intruderVersion, setIntruderVersion] = useState(0);
	const [scrollTop, setScrollTop] = useState(0);
	const listRef = useRef<HTMLDivElement>(null);

	/** Runs an async UI action, surfacing failures instead of swallowing them. */
	const run = useCallback(
		(p: Promise<unknown>) =>
			p.catch((e: unknown) =>
				setErr(e instanceof Error ? e.message : String(e)),
			),
		[],
	);

	const refresh = useCallback(async () => {
		const params: Record<string, string> = { limit: "10000" };
		if (filters.q) params.q = filters.q;
		if (filters.source) params.source = filters.source;
		if (filters.inScope) params.in_scope = filters.inScope;
		const data = await api.listFlows(params);
		setFlows(data.flows);
		setTotal(data.total);
	}, [filters]);

	const refreshScope = useCallback(async () => {
		setRules((await api.listScope()).rules);
	}, []);

	// keep the latest run() in scope without re-subscribing effects
	const runRef = useRef(run);
	useEffect(() => {
		runRef.current = run;
	}, [run]);

	useEffect(() => {
		runRef.current(refresh());
	}, [refresh]);

	useEffect(() => {
		runRef.current(refreshScope());
	}, [refreshScope]);

	// live updates over /v1/events
	const selectedIdRef = useRef<number | null>(null);
	useEffect(() => {
		selectedIdRef.current = selected?.id ?? null;
	}, [selected]);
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
			await refreshScope();
			const { flow } = await api.getFlow(flowId);
			setSelected(flow);
			runRef.current(refresh());
		},
		[refreshScope, refresh, escapeRegex],
	);

	useEffect(() => {
		let ws: WebSocket | null = null;
		let closed = false;
		let retry: ReturnType<typeof setTimeout> | null = null;
		const connect = () => {
			ws = new WebSocket(api.eventsUrl());
			ws.onopen = () => setLive(true);
			ws.onclose = () => {
				setLive(false);
				// engine restarts shouldn't leave the UI deaf
				if (!closed) retry = setTimeout(connect, 2000);
			};
			ws.onmessage = (e) => {
				const msg = JSON.parse(e.data) as {
					type: string;
					kind?: string;
					id?: number;
				};
				if (msg.type === "flow") {
					runRef.current(refresh());
					if (
						msg.kind === "done" &&
						selectedIdRef.current !== null &&
						msg.id === selectedIdRef.current
					) {
						runRef.current(openFlow(selectedIdRef.current));
					}
				}
				if (msg.type === "intercept") {
					setInterceptVersion((v) => v + 1);
				}
				if (msg.type === "intruder") {
					setIntruderVersion((v) => v + 1);
				}
			};
		};
		connect();
		return () => {
			closed = true;
			if (retry !== null) clearTimeout(retry);
			ws?.close();
		};
	}, [refresh, openFlow]);

	/** Loads a flow's exact request bytes into the Repeater tab. Each import
	 * opens a NEW tab named after the flow (Burp-style) instead of
	 * overwriting the active tab, and carries the flow's scheme/port so an
	 * https flow does not leave the sender as plaintext http. */
	const sendToRepeater = useCallback((flow: FlowDetail) => {
		const head = atob(flow.req_head_b64); // latin1 — byte-exact
		const rest =
			flow.req_body_len === 0
				? Promise.resolve(null)
				: api.getBody(flow.id, "req");
		runRef.current(
			(async () => {
				const body = await rest;
				setRepeaterImport({
					text: `${head}${body === null ? "" : body}`,
					seq: Date.now(),
					name: `#${flow.id} ${flow.method} ${flow.target}`.slice(0, 40),
					scheme: flow.scheme === "https" ? "https" : "http",
					port: flow.port === 0 ? undefined : flow.port,
				});
				setTab("repeater");
			})(),
		);
	}, []);

	/** Same, from anywhere a flow id is known (e.g. the Sitemap pane). */
	const sendFlowIdToRepeater = useCallback(
		(flowId: number) => {
			runRef.current(
				(async () => {
					const { flow } = await api.getFlow(flowId);
					sendToRepeater(flow);
				})(),
			);
		},
		[sendToRepeater],
	);

	/** History → Comparer: the first click fills slot A, the second fills B
	 * and opens the Comparer tab. */
	const addToComparer = useCallback((flowId: number) => {
		setComparerImport((prev) => ({
			flowId,
			seq: Date.now(),
			fillsB: prev !== null,
		}));
		setTab("comparer");
	}, []);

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
		runRef.current(api.getBody(selected.id, side).then(setBodyText));
	}, [selected, side]);

	// what the engine thinks of the response body when the render view opens
	useEffect(() => {
		setRenderMeta(null);
		if (view !== "render" || !selected || side !== "res") return;
		runRef.current(api.renderMeta(selected.id, "res").then(setRenderMeta));
	}, [view, selected, side]);

	// the Render preview always shows the decoded body (no chunked framing,
	// no gzip) — the engine prepares it, so the UI only points a frame at it
	function renderBody(): string {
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

	return (
		<div style={{ display: "flex", flexDirection: "column", height: "100vh" }}>
			<div
				style={{
					display: "flex",
					gap: 8,
					padding: 6,
					alignItems: "center",
					borderBottom: "1px solid var(--line)",
				}}
			>
				<strong style={{ color: "var(--accent)" }}>burpclone</strong>
				<span
					className="muted"
					style={{ display: "inline-flex", alignItems: "center" }}
				>
					<span
						className={`led ${live ? "on" : "off"}`}
						title={live ? "engine connected" : "engine offline"}
					/>
					{live ? "tap live" : "tap down"}
				</span>
				<button type="button" onClick={() => setTab("history")}>
					History
				</button>
				<button type="button" onClick={() => setTab("intercept")}>
					Intercept
				</button>
				<button type="button" onClick={() => setTab("repeater")}>
					Repeater
				</button>
				<button type="button" onClick={() => setTab("intruder")}>
					Intruder
				</button>
				<Dropdown
					label="Tools"
					items={[
						["rules", "Match & Replace"],
						["decoder", "Decoder"],
						["macros", "Macros"],
						["comparer", "Comparer"],
						["sitemap", "Sitemap"],
					]}
					onPick={(key) => setTab(key as typeof tab)}
					active={[
						"rules",
						"decoder",
						"macros",
						"comparer",
						"sitemap",
					].includes(tab)}
				/>
				<button type="button" onClick={() => setTab("browser")}>
					Browser
				</button>
				<Dropdown
					label="Project"
					items={[["scope", "Scope"]]}
					onPick={(key) => setTab(key as typeof tab)}
					active={tab === "scope"}
				/>
				{tab === "history" && (
					<>
						<input
							placeholder="search (FTS)…"
							value={filters.q}
							onChange={(e) => setFilters({ ...filters, q: e.target.value })}
							style={{ width: 200 }}
						/>
						<select
							value={filters.source}
							onChange={(e) =>
								setFilters({ ...filters, source: e.target.value })
							}
						>
							<option value="">all sources</option>
							<option value="proxy">proxy</option>
							<option value="import">import</option>
							<option value="repeater">repeater</option>
							<option value="intruder">intruder</option>
							<option value="macro">macro</option>
						</select>
						<select
							value={filters.inScope}
							onChange={(e) =>
								setFilters({ ...filters, inScope: e.target.value })
							}
						>
							<option value="">all scope</option>
							<option value="1">in scope</option>
							<option value="0">out of scope</option>
						</select>
						<span className="muted">{total} flows</span>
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
						<button
							type="button"
							onClick={() => runRef.current(api.openBrowser())}
						>
							Open Browser
						</button>
					</>
				)}
			</div>

			{err !== null && (
				<div
					style={{
						display: "flex",
						gap: 8,
						padding: "4px 8px",
						background: "#3d1d20",
						color: "#ff7b72",
						borderBottom: "1px solid var(--line)",
						alignItems: "center",
					}}
				>
					<span style={{ flex: 1 }}>{err}</span>
					<button type="button" onClick={() => setErr(null)}>
						dismiss
					</button>
				</div>
			)}

			{tab === "history" ? (
				<div style={{ display: "flex", flex: 1, minHeight: 0 }}>
					<div
						ref={listRef}
						onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
						style={{
							width: "52%",
							overflowY: "auto",
							borderRight: "1px solid var(--line)",
							position: "relative",
						}}
					>
						<div style={{ height: flows.length * ROW_H, position: "relative" }}>
							{slice.map((flow, i) => (
								<button
									type="button"
									key={flow.id}
									onClick={() => runRef.current(openFlow(flow.id))}
									style={{
										position: "absolute",
										top: (start + i) * ROW_H,
										height: ROW_H,
										width: "100%",
										display: "flex",
										gap: 8,
										alignItems: "center",
										padding: "0 8px",
										cursor: "pointer",
										textAlign: "left",
										background:
											selected?.id === flow.id ? "#1d2733" : undefined,
										border: "none",
										borderBottom: "1px solid var(--bg-input)",
									}}
								>
									<span className="muted" style={{ width: 44 }}>
										{flow.id}
									</span>
									<span style={{ width: 64, color: "#d2a8ff" }}>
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
										{flow.port === 80 || flow.port === 443
											? ""
											: `:${flow.port}`}
										{flow.target}
									</span>
									{flow.in_scope === 0 && (
										<span className="badge out">out</span>
									)}
									{flow.fidelity === "reconstructed" && (
										<span className="badge out">har</span>
									)}
								</button>
							))}
						</div>
					</div>
					<div
						style={{
							flex: 1,
							display: "flex",
							flexDirection: "column",
							minHeight: 0,
						}}
					>
						{selected === null ? (
							<p className="muted" style={{ padding: 12 }}>
								select a flow to inspect
							</p>
						) : (
							<>
								<div
									style={{ padding: 8, borderBottom: "1px solid var(--line)" }}
								>
									<strong style={{ color: "#d2a8ff" }}>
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
										{selected.duration_ms ?? "?"}ms · req{" "}
										{selected.req_body_len}B · res {selected.res_body_len}B
										{selected.res_body_truncated === 1 ? " (truncated)" : ""}
									</span>
									{selected.in_scope === 1 ? (
										<span className="badge in">in scope</span>
									) : (
										<button
											type="button"
											style={{ marginLeft: 8 }}
											onClick={() =>
												runRef.current(
													addHostToScope(selected.host, selected.id),
												)
											}
										>
											+ host to scope
										</button>
									)}
									<button
										type="button"
										style={{ marginLeft: 8 }}
										onClick={() => sendToRepeater(selected)}
									>
										Send to Repeater
									</button>
									<button
										type="button"
										style={{ marginLeft: 8 }}
										onClick={() => addToComparer(selected.id)}
									>
										Add to Comparer
									</button>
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
								<div style={{ display: "flex", gap: 6, padding: 6 }}>
									<button type="button" onClick={() => setSide("req")}>
										Request
									</button>
									<button type="button" onClick={() => setSide("res")}>
										Response
									</button>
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
											style={{
												fontWeight: view === "render" ? "bold" : undefined,
												borderColor:
													view === "render" ? "var(--accent)" : undefined,
											}}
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
									<pre
										style={{
											margin: 0,
											padding: 8,
											overflow: "auto",
											flex: 1,
											whiteSpace: "pre-wrap",
											wordBreak: "break-all",
										}}
									>
										{(() => {
											const headText =
												side === "req"
													? reqHead
													: resHead || "(no response head yet)";
											const bodyText = renderBody();
											return (
												<HttpView
													head={headText}
													body={bodyText === "(no body)" ? null : bodyText}
													showEsc={showEsc}
												/>
											);
										})()}
									</pre>
								)}
							</>
						)}
					</div>
				</div>
			) : tab === "scope" ? (
				<div
					style={{
						padding: 10,
						display: "flex",
						flexDirection: "column",
						gap: 10,
						maxWidth: 700,
					}}
				>
					<div style={{ display: "flex", gap: 6 }}>
						<select
							value={scopeKind}
							onChange={(e) =>
								setScopeKind(e.target.value as "include" | "exclude")
							}
						>
							<option value="include">include</option>
							<option value="exclude">exclude</option>
						</select>
						<input
							placeholder="host regex, e.g. .*\.lab\.local"
							value={scopeRegex}
							onChange={(e) => setScopeRegex(e.target.value)}
							style={{ flex: 1 }}
						/>
						<button
							type="button"
							onClick={() => {
								if (scopeRegex === "") return;
								const kind = scopeKind;
								const host_regex = scopeRegex;
								setScopeRegex("");
								run(
									(async () => {
										await api.addScope({ kind, host_regex });
										await refreshScope();
									})(),
								);
							}}
						>
							Add rule
						</button>
					</div>
					{rules.map((rule) => (
						<div
							key={rule.id}
							style={{ display: "flex", gap: 8, alignItems: "center" }}
						>
							<span className={`badge ${rule.enabled === 1 ? "in" : "out"}`}>
								{rule.kind}
							</span>
							<span style={{ flex: 1 }}>{rule.host_regex}</span>
							<button
								type="button"
								onClick={() =>
									run(
										(async () => {
											await api.toggleScope(rule.id, rule.enabled === 0);
											await refreshScope();
										})(),
									)
								}
							>
								{rule.enabled === 1 ? "disable" : "enable"}
							</button>
							<button
								type="button"
								onClick={() =>
									run(
										(async () => {
											await api.deleteScope(rule.id);
											await refreshScope();
										})(),
									)
								}
							>
								delete
							</button>
						</div>
					))}
					<p className="muted">
						Empty scope = every manually browsed request is forwarded but
						flagged out-of-scope; Repeater/agent traffic is hard-blocked
						(ADR-9).
					</p>
				</div>
			) : tab === "rules" ? (
				<RulesTab run={run} />
			) : tab === "repeater" ? (
				<RepeaterTab importPayload={repeaterImport} run={run} />
			) : tab === "intruder" ? (
				<IntruderTab version={intruderVersion} run={run} />
			) : tab === "decoder" ? (
				<DecoderTab run={run} />
			) : tab === "browser" ? (
				<BrowserTab run={run} />
			) : tab === "macros" ? (
				<MacrosTab run={run} />
			) : tab === "sitemap" ? (
				<SitemapTab run={run} sendToRepeater={sendFlowIdToRepeater} />
			) : tab === "comparer" ? (
				<ComparerTab run={run} importPick={comparerImport} />
			) : (
				<InterceptTab version={interceptVersion} run={run} />
			)}
		</div>
	);
}

/**
 * A small button + menu used to keep the tab bar short: the tool and
 * project tabs collapse under one button each. The menu closes on pick or
 * on blur.
 */
function Dropdown({
	label,
	items,
	onPick,
	active,
}: {
	label: string;
	items: [string, string][];
	onPick: (key: string) => void;
	active: boolean;
}) {
	const [open, setOpen] = useState(false);
	return (
		<span style={{ position: "relative", display: "inline-flex" }}>
			<button
				type="button"
				style={{
					fontWeight: active ? "bold" : undefined,
					borderColor: active ? "var(--accent)" : undefined,
				}}
				onClick={() => setOpen((v) => !v)}
			>
				{label} {open ? "▴" : "▾"}
			</button>
			{open && (
				<div
					style={{
						position: "absolute",
						top: "100%",
						left: 0,
						zIndex: 10,
						display: "flex",
						flexDirection: "column",
						background: "var(--bg-input)",
						border: "1px solid var(--line)",
						borderRadius: 4,
						minWidth: 150,
						padding: 2,
					}}
				>
					{items.map(([key, name]) => (
						<button
							type="button"
							key={key}
							style={{
								textAlign: "left",
								background: "transparent",
								border: "none",
							}}
							onClick={() => {
								onPick(key);
								setOpen(false);
							}}
						>
							{name}
						</button>
					))}
				</div>
			)}
		</span>
	);
}
