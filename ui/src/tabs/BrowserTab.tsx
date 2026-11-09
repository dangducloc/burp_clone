import { useCallback, useEffect, useState } from "react";
import { api } from "../lib/api";
import type { BrowserEvent, BrowserTab as BrowserTabInfo } from "../lib/types";

interface Props {
	/** Surfaces async failures to the app-wide error banner. */
	run: (p: Promise<unknown>) => void;
}

function initiatorLabel(raw: string | null): string {
	if (raw === null) return "?";
	try {
		const parsed = JSON.parse(raw) as { type?: string; url?: string };
		return parsed.type ?? "?";
	} catch {
		return "?";
	}
}

/** Browser panel (M7): live tabs from the CDP session and the recent
 * browser events — flow correlations and blocked out-of-scope
 * navigations. */
export function BrowserTab({ run }: Props) {
	const [tabs, setTabs] = useState<BrowserTabInfo[]>([]);
	const [events, setEvents] = useState<BrowserEvent[]>([]);
	const [err, setErr] = useState<string | null>(null);

	const refresh = useCallback(async () => {
		try {
			const [t, e] = await Promise.all([
				api.browserTabs(),
				api.browserEvents({ limit: 100 }),
			]);
			setTabs(t.tabs);
			setEvents(e.events);
			setErr(null);
		} catch (e) {
			// e.g. engine started without `bc serve` wiring the browser
			setErr(e instanceof Error ? e.message : String(e));
		}
	}, []);

	useEffect(() => {
		run(refresh());
		// a live browser session changes under us; poll while visible
		const timer = setInterval(refresh, 3000);
		return () => clearInterval(timer);
	}, [refresh, run]);

	return (
		<div
			style={{
				padding: 10,
				display: "flex",
				flexDirection: "column",
				gap: 10,
				maxWidth: 960,
				overflowY: "auto",
			}}
		>
			{err !== null && <p className="muted">{err}</p>}
			<div style={{ display: "flex", gap: 6, alignItems: "center" }}>
				<strong>tabs</strong>
				<span className="muted">{tabs.length}</span>
				<button type="button" onClick={() => run(refresh())}>
					Refresh
				</button>
			</div>
			{tabs.length === 0 && (
				<p className="muted">
					no browser session — use Open Browser (History tab) or `bc browser
					open`
				</p>
			)}
			{tabs.map((tab) => (
				<div
					key={tab.targetId}
					style={{ display: "flex", gap: 8, alignItems: "center" }}
				>
					<span className="muted" style={{ width: 90 }}>
						{tab.targetId.slice(0, 10)}
					</span>
					<span style={{ flex: 1, overflowWrap: "anywhere" }}>{tab.url}</span>
					<span className="muted">{tab.title}</span>
				</div>
			))}
			<div style={{ display: "flex", gap: 6, alignItems: "center" }}>
				<strong>events</strong>
				<span className="muted">
					correlations + blocked navigations (newest first)
				</span>
			</div>
			{events.length === 0 && <p className="muted">no browser events yet</p>}
			{events.map((ev) => (
				<div
					key={ev.id}
					style={{ display: "flex", gap: 8, alignItems: "center" }}
				>
					<span className={`badge ${ev.kind === "nav_blocked" ? "err" : "in"}`}>
						{ev.kind === "nav_blocked" ? "blocked" : "tab"}
					</span>
					<span className="muted" style={{ width: 70 }}>
						{ev.tab_id === null ? "?" : ev.tab_id.slice(0, 10)}
					</span>
					<span className="muted" style={{ width: 80 }}>
						flow {ev.flow_id ?? "-"}
					</span>
					<span className="muted" style={{ width: 110 }}>
						{ev.kind === "correlation"
							? `${ev.resource_type ?? "?"} · conf ${ev.confidence}`
							: ""}
					</span>
					<span style={{ flex: 1, overflowWrap: "anywhere" }}>
						{ev.url ??
							`flow #${ev.flow_id} (${initiatorLabel(ev.initiator)} init)`}
					</span>
				</div>
			))}
			<p className="muted">
				Correlations pair proxy flows with browser requests (method + host +
				path, FIFO); confidence 0.9 = single tab candidate, 0.4 = several tabs
				could have issued the request. Document navigations outside scope are
				blocked in the engine (ADR-9 / ADR-10).
			</p>
		</div>
	);
}
