import { useCallback, useEffect, useRef, useState } from "react";
import { Sidebar } from "./components/Sidebar";
import { Toolbar } from "./components/Toolbar";
import { api } from "./lib/api";
import { useLiveEvents, useScopeRules, useTheme } from "./lib/hooks";
import { onPop, pushTab, readTab, type TabName } from "./lib/router";
import type { FlowDetail, HistoryFilters } from "./lib/types";
import { AgentTab } from "./tabs/AgentTab";
import { BrowserTab } from "./tabs/BrowserTab";
import { ChatTab } from "./tabs/ChatTab";
import { ComparerTab } from "./tabs/ComparerTab";
import { DecoderTab } from "./tabs/DecoderTab";
import { HistoryTab } from "./tabs/HistoryTab";
import { InterceptTab } from "./tabs/InterceptTab";
import { IntruderTab } from "./tabs/IntruderTab";
import { MacrosTab } from "./tabs/MacrosTab";
import { OastTab } from "./tabs/OastTab";
import { RepeaterTab } from "./tabs/RepeaterTab";
import { RulesTab } from "./tabs/RulesTab";
import { ScannerTab } from "./tabs/ScannerTab";
import { ScopeTab } from "./tabs/ScopeTab";
import { SitemapTab } from "./tabs/SitemapTab";

const VIEW_TITLES: Record<TabName, string> = {
	history: "History",
	intercept: "Intercept",
	repeater: "Repeater",
	intruder: "Intruder",
	scanner: "Scanner",
	decoder: "Decoder",
	rules: "Match & Replace",
	macros: "Macros",
	comparer: "Comparer",
	sitemap: "Sitemap",
	oast: "OAST",
	browser: "Browser",
	scope: "Scope",
	agent: "Agent",
	chat: "Chat",
};

/** Whether the sidebar is currently an overlay drawer (sm breakpoint). */
const isDrawer = () => window.matchMedia("(max-width: 799px)").matches;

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
	// History → Chat: pins a flow as context for the next chat question
	const [chatPin, setChatPin] = useState<{
		flowId: number;
		seq: number;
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
	// a WebSocket message landed on a flow: the History detail re-reads its
	// frame list (the event itself carries no payload — see bus.js)
	const [wsEvent, setWsEvent] = useState<{ seq: number; flowId: number }>({
		seq: 0,
		flowId: 0,
	});
	// the active scanner: which flow is staged for a scan (History's "+ Scan")
	// and a counter the tab re-reads on while a scan runs
	const [scannerTarget, setScannerTarget] = useState<number | null>(null);
	const [scannerVersion, setScannerVersion] = useState(0);
	// OAST: bumped when a callback lands, so the tab re-reads the lists
	const [oastVersion, setOastVersion] = useState(0);
	// the extension bridge: bumped when it reports DOM sinks
	const [browserVersion, setBrowserVersion] = useState(0);
	// the multi-step agent: bumped when a task reports progress
	const [agentVersion, setAgentVersion] = useState(0);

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
		onWsMessage: (flowId) => setWsEvent({ seq: Date.now(), flowId }),
		onScanner: () => setScannerVersion((v) => v + 1),
		onOast: () => setOastVersion((v) => v + 1),
		onBrowser: (kind, flowId) => {
			// the extension asked for a page in Repeater: open it
			if (kind === "send_to_repeater" && flowId !== undefined) {
				sendFlowIdToRepeater(flowId);
			} else {
				setBrowserVersion((v) => v + 1);
			}
		},
		onAgent: () => setAgentVersion((v) => v + 1),
	});
	const scopeRules = useScopeRules();
	// narrow windows start with the drawer closed so the content gets the
	// full width first; wide windows keep the sidebar open
	const [sidebarOpen, setSidebarOpen] = useState(
		() => window.innerWidth >= 800,
	);
	const toggleRef = useRef<HTMLButtonElement>(null);

	/** Closes the sidebar; on the sm drawer this also hands focus back to
	 * the toggle button (required for keyboard users). */
	const closeSidebar = useCallback(() => {
		setSidebarOpen(false);
		if (isDrawer()) toggleRef.current?.focus();
	}, []);

	// the drawer closes on Esc (and refocuses the toggle)
	useEffect(() => {
		if (!sidebarOpen || !isDrawer()) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") closeSidebar();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [sidebarOpen, closeSidebar]);

	/** Focus trap for the drawer: Tab cycles inside the sidebar instead of
	 * reaching the hidden main column behind the backdrop. */
	const trapSidebarFocus = useCallback((e: React.KeyboardEvent) => {
		if (e.key !== "Tab" || !isDrawer()) return;
		const scope = e.currentTarget as HTMLElement;
		const focusables = scope.querySelectorAll<HTMLElement>(
			"button:not([disabled]), a[href], input",
		);
		if (focusables.length === 0) return;
		const first = focusables[0];
		const last = focusables[focusables.length - 1];
		const active = scope.ownerDocument.activeElement;
		if (e.shiftKey && active === first) {
			e.preventDefault();
			last.focus();
		} else if (!e.shiftKey && active === last) {
			e.preventDefault();
			first.focus();
		}
	}, []);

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

	/** History → Chat: pins the flow as context; jumps to the Chat tab. */
	const sendToChat = useCallback(
		(flowId: number) => {
			setChatPin({ flowId, seq: Date.now() });
			setTab("chat");
		},
		[setTab],
	);

	/** History -> Scanner: stages the flow for a scan and jumps to the tab.
	 * The scan itself still needs an explicit plan preview and confirmation. */
	const sendToScanner = useCallback(
		(flowId: number) => {
			setScannerTarget(flowId);
			setTab("scanner");
		},
		[setTab],
	);

	return (
		<div className={`app ${theme}`}>
			<Sidebar
				tab={tab}
				open={sidebarOpen}
				onToggle={() => (sidebarOpen ? closeSidebar() : setSidebarOpen(true))}
				onPick={(key) => {
					setTab(key);
					// picking a tool from the drawer closes it
					if (isDrawer()) closeSidebar();
				}}
				onClose={closeSidebar}
				onKeyDown={trapSidebarFocus}
			/>
			<div className="main">
				<Toolbar
					tab={tab}
					title={VIEW_TITLES[tab]}
					filters={filters}
					onFiltersChange={setFilters}
					theme={theme}
					onToggleTheme={toggleTheme}
					sidebarOpen={sidebarOpen}
					onToggleSidebar={() => setSidebarOpen((v) => !v)}
					toggleRef={toggleRef}
					onOpenBrowser={() => run(api.openBrowser())}
					fileRef={fileRef}
					onImportFile={(file) => run(importSnapshot(file))}
				/>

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
							wsEvent={wsEvent}
							sendToRepeater={sendToRepeater}
							addToComparer={addToComparer}
							sendToChat={sendToChat}
							sendToScanner={sendToScanner}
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
					) : tab === "scanner" ? (
						<ScannerTab
							run={run}
							flowId={scannerTarget}
							version={scannerVersion}
						/>
					) : tab === "intruder" ? (
						<IntruderTab version={intruderVersion} run={run} />
					) : tab === "decoder" ? (
						<DecoderTab run={run} />
					) : tab === "browser" ? (
						<BrowserTab run={run} version={browserVersion} />
					) : tab === "macros" ? (
						<MacrosTab run={run} />
					) : tab === "sitemap" ? (
						<SitemapTab
							run={run}
							sendToRepeater={sendFlowIdToRepeater}
							addToComparer={addToComparer}
							version={flowEvent.seq}
						/>
					) : tab === "oast" ? (
						<OastTab run={run} version={oastVersion} />
					) : tab === "comparer" ? (
						<ComparerTab run={run} importPick={comparerImport} />
					) : tab === "chat" ? (
						<ChatTab run={run} pinFlow={chatPin} />
					) : tab === "agent" ? (
						<AgentTab run={run} version={agentVersion} />
					) : (
						<InterceptTab version={interceptVersion} run={run} />
					)}
				</div>

				<div className="statusbar">
					<span
						className={`status-dot ${live ? "" : "off"}`}
						aria-hidden="true"
					/>
					<span className="status-live">{live ? "tap live" : "tap down"}</span>
					<span className="spacer" />
					<span className="status-scope">
						{(() => {
							const active = scopeRules.filter((r) => r.enabled === 1);
							const inc = active.filter((r) => r.kind === "include").length;
							const exc = active.filter((r) => r.kind === "exclude").length;
							return active.length === 0
								? "Scope empty"
								: `${active.length} rule${active.length === 1 ? "" : "s"} · ${inc} include, ${exc} exclude`;
						})()}
					</span>
				</div>
			</div>
		</div>
	);
}
