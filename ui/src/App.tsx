import { useCallback, useEffect, useRef, useState } from "react";
import { Dropdown } from "./components/Dropdown";
import { api } from "./lib/api";
import { useLiveEvents, useTheme } from "./lib/hooks";
import { onPop, pushTab, readTab, type TabName } from "./lib/router";
import type { FlowDetail, HistoryFilters } from "./lib/types";
import { BrowserTab } from "./tabs/BrowserTab";
import { ComparerTab } from "./tabs/ComparerTab";
import { DecoderTab } from "./tabs/DecoderTab";
import { HistoryTab } from "./tabs/HistoryTab";
import { InterceptTab } from "./tabs/InterceptTab";
import { IntruderTab } from "./tabs/IntruderTab";
import { MacrosTab } from "./tabs/MacrosTab";
import { RepeaterTab } from "./tabs/RepeaterTab";
import { RulesTab } from "./tabs/RulesTab";
import { ScopeTab } from "./tabs/ScopeTab";
import { SitemapTab } from "./tabs/SitemapTab";

/** The left navigation: grouped like Burp's tool tree but flatter —
 * every entry is one click away, no dropdowns in the sidebar itself. */
const NAV_GROUPS: { title: string; items: [TabName, string][] }[] = [
	{
		title: "proxy",
		items: [
			["history", "History"],
			["intercept", "Intercept"],
		],
	},
	{
		title: "send",
		items: [
			["repeater", "Repeater"],
			["intruder", "Intruder"],
		],
	},
	{
		title: "tools",
		items: [
			["decoder", "Decoder"],
			["rules", "Match & Replace"],
			["macros", "Macros"],
			["comparer", "Comparer"],
			["sitemap", "Sitemap"],
		],
	},
	{
		title: "project",
		items: [
			["browser", "Browser"],
			["scope", "Scope"],
		],
	},
];

export function App() {
	// the tab is mirrored to the URL path (/repeater, /intruder, …): it
	// starts from the path, navigation pushes a history entry, and the
	// browser's back button lands on the previous tool
	const [tab, setTabState] = useState<TabName>(() =>
		readTab(window.location.pathname),
	);
	const setTab = useCallback((t: TabName) => {
		setTabState(t);
		pushTab(t);
	}, []);
	useEffect(() => onPop(setTabState), []);

	const [theme, toggleTheme] = useTheme();
	const [err, setErr] = useState<string | null>(null);
	// success feedback for non-blocking actions (project import)
	const [notice, setNotice] = useState<string | null>(null);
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
	const [interceptVersion, setInterceptVersion] = useState(0);
	const [intruderVersion, setIntruderVersion] = useState(0);
	// history query controls live next to the toolbar, the list lives in
	// HistoryTab — both sides of the state meet in the middle here
	const [filters, setFilters] = useState<HistoryFilters>({
		q: "",
		source: "",
		inScope: "",
	});
	// every flow mutation (live WS event, scope pruning) bumps this —
	// HistoryTab refreshes on it
	const [flowEvent, setFlowEvent] = useState<{
		seq: number;
		kind?: string;
		id?: number;
	}>({ seq: 0 });

	/** Runs an async UI action, surfacing failures instead of swallowing them. */
	const run = useCallback(
		(p: Promise<unknown>) =>
			p.catch((e: unknown) =>
				setErr(e instanceof Error ? e.message : String(e)),
			),
		[],
	);

	/** Project snapshot import: a file picker + merge upload. The result
	 * (and any failure) shows in the same bar as engine errors. */
	const fileRef = useRef<HTMLInputElement>(null);
	const importSnapshot = useCallback(async (file: File) => {
		try {
			const stats = await api.importProject(file);
			setNotice(
				`imported ${stats.flows} flow(s), ${stats.findings} finding(s) from ${file.name}`,
			);
		} catch (e: unknown) {
			setErr(e instanceof Error ? e.message : String(e));
		}
	}, []);

	const live = useLiveEvents({
		onFlow: (kind, id) => setFlowEvent({ seq: Date.now(), kind, id }),
		onIntercept: () => setInterceptVersion((v) => v + 1),
		onIntruder: () => setIntruderVersion((v) => v + 1),
	});

	/** Loads a flow's exact request bytes into the Repeater tab. Each import
	 * opens a NEW tab named after the flow (Burp-style) instead of
	 * overwriting the active tab, and carries the flow's scheme/port so an
	 * https flow does not leave the sender as plaintext http. */
	const sendToRepeater = useCallback(
		(flow: FlowDetail) => {
			setTab("repeater");
			run(
				(async () => {
					const head = atob(flow.req_head_b64); // latin1 — byte-exact
					const body =
						flow.req_body_len === 0 ? null : await api.getBody(flow.id, "req");
					setRepeaterImport({
						text: `${head}${body === null ? "" : body}`,
						seq: Date.now(),
						name: `#${flow.id} ${flow.method} ${flow.target}`.slice(0, 40),
						scheme: flow.scheme === "https" ? "https" : "http",
						port: flow.port === 0 ? undefined : flow.port,
					});
				})(),
			);
		},
		[setTab, run],
	);

	/** Same, from anywhere a flow id is known (e.g. the Sitemap pane). */
	const sendFlowIdToRepeater = useCallback(
		(flowId: number) => {
			run(
				(async () => {
					const { flow } = await api.getFlow(flowId);
					sendToRepeater(flow);
				})(),
			);
		},
		[sendToRepeater, run],
	);

	/** History → Comparer: the first click fills slot A, the second fills B
	 * and opens the Comparer tab. */
	const addToComparer = useCallback(
		(flowId: number) => {
			setComparerImport((prev) => ({
				flowId,
				seq: Date.now(),
				fillsB: prev !== null,
			}));
			setTab("comparer");
		},
		[setTab],
	);

	return (
		<div className="app">
			<aside className="sidebar">
				<div className="sidebar-brand">
					<span className="traffic" aria-hidden="true">
						<i />
						<i />
						<i />
					</span>
					<strong className="brand">burpclone</strong>
				</div>
				<nav className="sidebar-nav" aria-label="tool navigation">
					{NAV_GROUPS.map((group) => (
						<div className="nav-group" key={group.title}>
							<span className="nav-title">{group.title}</span>
							{group.items.map(([key, name]) => (
								<button
									type="button"
									key={key}
									className={tab === key ? "nav-btn is-active" : "nav-btn"}
									onClick={() => setTab(key)}
								>
									{name}
								</button>
							))}
						</div>
					))}
				</nav>
			</aside>
			<div className="main">
				<div className="toolbar">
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
					{tab === "history" && (
						<>
							<input
								className="search"
								placeholder="search (FTS)…"
								value={filters.q}
								onChange={(e) => setFilters({ ...filters, q: e.target.value })}
							/>
							<Dropdown
								label="all sources"
								value={filters.source}
								isFiltering={filters.source !== ""}
								items={[
									["", "all sources"],
									["proxy", "proxy"],
									["import", "import"],
									["repeater", "repeater"],
									["intruder", "intruder"],
									["macro", "macro"],
								]}
								onPick={(key) => setFilters({ ...filters, source: key })}
							/>
							<Dropdown
								label="all scope"
								value={filters.inScope}
								isFiltering={filters.inScope !== ""}
								items={[
									["", "all scope"],
									["1", "in scope"],
									["0", "out of scope"],
								]}
								onPick={(key) => setFilters({ ...filters, inScope: key })}
							/>
						</>
					)}
					<span style={{ flex: 1, minWidth: 8 }} />
					{tab === "history" && (
						<button type="button" onClick={() => run(api.openBrowser())}>
							Open Browser
						</button>
					)}
					{/* Burp-style "save project to disk": the browser's download
						dialog picks the location; the engine streams a snapshot that
						carries every flow, body and finding in one file */}
					<a
						className="tb-btn"
						href="/v1/project/export"
						download
						title="save the whole project (flows + bodies) to a snapshot file"
					>
						save project
					</a>
					{/* ...and the merge counterpart: pick a snapshot, its flows
						join the live project without deleting anything */}
					<input
						ref={fileRef}
						type="file"
						accept=".sqlite,.sqlite3,application/x-sqlite3"
						hidden
						onChange={(e) => {
							const file = e.target.files?.[0];
							if (file !== undefined) run(importSnapshot(file));
							e.target.value = "";
						}}
					/>
					<button
						type="button"
						className="tb-btn"
						title="load a project snapshot file; its flows are merged into this project"
						onClick={() => fileRef.current?.click()}
					>
						load project
					</button>
					<button
						type="button"
						className="tb-btn"
						title={
							theme === "dark"
								? "switch to light theme"
								: "switch to dark theme"
						}
						onClick={toggleTheme}
					>
						{theme === "dark" ? "light" : "dark"}
					</button>
				</div>

				{err !== null && (
					<div className="errbar">
						<span style={{ flex: 1 }}>{err}</span>
						<button type="button" onClick={() => setErr(null)}>
							dismiss
						</button>
					</div>
				)}
				{notice !== null && (
					<div className="noticebar">
						<span style={{ flex: 1 }}>{notice}</span>
						<button type="button" onClick={() => setNotice(null)}>
							dismiss
						</button>
					</div>
				)}

				<div className="content">
					{tab === "history" ? (
						<HistoryTab
							run={run}
							filters={filters}
							flowEvent={flowEvent}
							sendToRepeater={sendToRepeater}
							addToComparer={addToComparer}
						/>
					) : tab === "scope" ? (
						<ScopeTab
							run={run}
							onFlowsChanged={() =>
								setFlowEvent((s) => ({ ...s, seq: Date.now() }))
							}
						/>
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
						<SitemapTab
							run={run}
							sendToRepeater={sendFlowIdToRepeater}
							addToComparer={addToComparer}
							version={flowEvent.seq}
						/>
					) : tab === "comparer" ? (
						<ComparerTab run={run} importPick={comparerImport} />
					) : (
						<InterceptTab version={interceptVersion} run={run} />
					)}
				</div>
			</div>
		</div>
	);
}
