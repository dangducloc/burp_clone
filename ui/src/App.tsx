import { useCallback, useEffect, useRef, useState } from "react";
import { Sidebar } from "./components/Sidebar";
import { Toolbar } from "./components/Toolbar";
import { api } from "./lib/api";
import { useLiveEvents, useScopeRules, useTheme } from "./lib/hooks";
import { flowResponse, type RepeaterImport } from "./lib/repeaterTabs";
import {
	onPop,
	pushRoute,
	type Route,
	readRoute,
	replaceRoute,
	TAB_TITLES,
	type TabName,
} from "./lib/router";
import type { FlowDetail, HistoryFilters } from "./lib/types";
import { BrowserTab } from "./tabs/BrowserTab";
import { CasesTab } from "./tabs/CasesTab";
import { ComparerTab } from "./tabs/ComparerTab";
import { DecoderTab } from "./tabs/DecoderTab";
import { HistoryTab } from "./tabs/HistoryTab";
import { InterceptTab } from "./tabs/InterceptTab";
import { IntruderTab } from "./tabs/IntruderTab";
import { MacrosTab } from "./tabs/MacrosTab";
import { OastTab } from "./tabs/OastTab";
import { RepeaterTab } from "./tabs/RepeaterTab";
import { RulesTab } from "./tabs/RulesTab";
import { ScopeTab } from "./tabs/ScopeTab";
import { SitemapTab } from "./tabs/SitemapTab";

const VIEW_TITLES = TAB_TITLES;

/** Whether the sidebar is currently an overlay drawer (sm breakpoint). */
const isDrawer = () => window.matchMedia("(max-width: 799px)").matches;

export function App() {
	// the route is mirrored to the URL path (/repeater, /repeater/<id>, …):
	// it starts from the path, navigation pushes a history entry, and the
	// browser's back button lands on the previous tool (or Repeater tab)
	const [route, setRouteState] = useState<Route>(() =>
		readRoute(window.location.pathname),
	);
	const tab = route.tab;
	const setTab = useCallback(
		(t: TabName) => {
			// re-entering the repeater keeps its sub-route: the tab strip owns
			// the id and RepeaterTab normalizes the URL on mount
			if (t === "repeater" && route.tab === "repeater") return;
			setRouteState({ tab: t, repeaterId: null });
			pushRoute({ tab: t, repeaterId: null });
		},
		[route.tab],
	);
	useEffect(() => onPop(setRouteState), []);

	/** URL sync for the Repeater tab strip: a switch inside the tool pushes
	 * a new entry (Back walks the strip), normalization rewrites in place. */
	const onRepeaterRoute = useCallback((id: number, replace: boolean) => {
		const next: Route = { tab: "repeater", repeaterId: id };
		setRouteState(next);
		if (replace) replaceRoute(next);
		else pushRoute(next);
	}, []);

	const [theme, toggleTheme] = useTheme();
	const [err, setErr] = useState<string | null>(null);
	// success feedback for non-blocking actions (project import)
	const [notice, setNotice] = useState<string | null>(null);
	const [repeaterImport, setRepeaterImport] = useState<RepeaterImport | null>(
		null,
	);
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
		doneIds: number[];
	}>({ seq: 0, doneIds: [] });
	// a WebSocket message landed on a flow: the History detail re-reads its
	// frame list (the event itself carries no payload — see bus.js)
	const [wsEvent, setWsEvent] = useState<{ seq: number; flowId: number }>({
		seq: 0,
		flowId: 0,
	});
	// OAST: bumped when a callback lands, so the tab re-reads the lists
	const [oastVersion, setOastVersion] = useState(0);
	// Cases opened from History focus after the Cases tab mounts.
	const [caseFocus, setCaseFocus] = useState<{
		id: number;
		seq: number;
	} | null>(null);
	// the extension bridge: bumped when it reports DOM sinks
	const [browserVersion, setBrowserVersion] = useState(0);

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

	// Coalesce a burst of flow events into one refresh. A page load can emit
	// dozens of events; each one used to refetch the entire History list.
	const pendingFlowEvent = useRef<{ seq: number; doneIds: number[] }>({
		seq: 0,
		doneIds: [],
	});
	const flowTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

	const live = useLiveEvents({
		onFlow: (kind, id) => {
			const pending = pendingFlowEvent.current;
			pending.seq += 1;
			if (kind === "done" && id !== undefined) pending.doneIds.push(id);
			if (flowTimer.current !== null) clearTimeout(flowTimer.current);
			flowTimer.current = setTimeout(() => {
				flowTimer.current = null;
				setFlowEvent({ ...pendingFlowEvent.current });
				pendingFlowEvent.current.doneIds = [];
			}, 100);
		},
		onIntercept: () => setInterceptVersion((v) => v + 1),
		onIntruder: () => setIntruderVersion((v) => v + 1),
		onWsMessage: (flowId) => setWsEvent({ seq: Date.now(), flowId }),
		onOast: () => setOastVersion((v) => v + 1),
		onBrowser: (kind, flowId) => {
			// the extension asked for a page in Repeater: open it
			if (kind === "send_to_repeater" && flowId !== undefined) {
				sendFlowIdToRepeater(flowId);
			} else {
				setBrowserVersion((v) => v + 1);
			}
		},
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

	/** Loads a flow's exact request bytes into the Repeater tab. The import
	 * opens the flow's tab (its id IS the flow id — a flow already on the
	 * strip just gets focused) instead of overwriting the active tab, and
	 * carries the flow's scheme/port so an https flow does not leave the
	 * sender as plaintext http. A flow that already has a response hands it
	 * to the tab too, so the pane shows it right away instead of
	 * "not sent". */
	const sendToRepeater = useCallback(
		(flow: FlowDetail) => {
			setTab("repeater");
			run(
				(async () => {
					const head = atob(flow.req_head_b64); // latin1 — byte-exact
					const body =
						flow.req_body_len === 0 ? null : await api.getBody(flow.id, "req");
					const res = await flowResponse(flow);
					setRepeaterImport({
						text: `${head}${body === null ? "" : body}`,
						seq: Date.now(),
						flowId: flow.id,
						name: `#${flow.id} ${flow.method} ${flow.target}`.slice(0, 40),
						scheme: flow.scheme === "https" ? "https" : "http",
						port: flow.port === 0 ? undefined : flow.port,
						...(res === null ? {} : { res }),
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

	const openCases = useCallback(
		(caseId?: number) => {
			setTab("cases");
			if (caseId !== undefined) setCaseFocus({ id: caseId, seq: Date.now() });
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
					{tab === "cases" ? (
						<CasesTab run={run} focus={caseFocus} />
					) : tab === "history" ? (
						<HistoryTab
							run={run}
							filters={filters}
							flowEvent={flowEvent}
							wsEvent={wsEvent}
							sendToRepeater={sendToRepeater}
							addToComparer={addToComparer}
							openCases={openCases}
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
						<RepeaterTab
							importPayload={repeaterImport}
							run={run}
							routeId={route.repeaterId}
							onRouteChange={onRepeaterRoute}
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
