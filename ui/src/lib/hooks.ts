/**
 * Shared React hooks: theme persistence and the live engine connection.
 */

import { useEffect, useRef, useState } from "react";
import { api } from "./api";
import type { ScopeRule } from "./types";

export type Theme = "light" | "dark";

/**
 * The scope rules, fetched once per mount and shared by the views that
 * mirror ADR-9 in the UI (History scope dots, Repeater's send guard).
 */
export function useScopeRules(): ScopeRule[] {
	const [rules, setRules] = useState<ScopeRule[]>([]);
	useEffect(() => {
		let cancelled = false;
		api
			.listScope()
			.then((data) => {
				if (!cancelled) setRules(data.rules);
			})
			.catch(() => {
				// engine offline — no scope mirroring; the engine still enforces
			});
		return () => {
			cancelled = true;
		};
	}, []);
	return rules;
}

/**
 * Theme: dark default, persisted; applied as a `th-dark` / `th-light`
 * class on <html> (so body and native widgets follow) — the app root
 * carries the same class per the design spec.
 */
export function useTheme(): [Theme, () => void] {
	const [theme, setTheme] = useState<Theme>(() => {
		try {
			return localStorage.getItem("theme") === "light" ? "light" : "dark";
		} catch {
			return "dark";
		}
	});
	useEffect(() => {
		document.documentElement.classList.toggle("th-dark", theme === "dark");
		document.documentElement.classList.toggle("th-light", theme === "light");
		try {
			localStorage.setItem("theme", theme);
		} catch {
			// storage unavailable — theme just doesn't persist
		}
	}, [theme]);
	return [theme, () => setTheme((t) => (t === "dark" ? "light" : "dark"))];
}

/**
 * Mirrors ADR-9 tier 1 in the UI: a host is in scope when at least one
 * enabled include rule matches it fully and no enabled exclude rule does.
 * With no include rules, everything is out of scope. Best-effort only —
 * the engine stays the source of truth.
 */
export function hostInScope(rules: ScopeRule[], host: string): boolean {
	const active = rules.filter((r) => r.enabled === 1);
	const includes = active.filter((r) => r.kind === "include");
	if (includes.length === 0) return false;
	try {
		const match = (pattern: string) =>
			new RegExp(`^(?:${pattern})$`, "i").test(host);
		return (
			includes.some((r) => match(r.host_regex)) &&
			!active.some((r) => r.kind === "exclude" && match(r.host_regex))
		);
	} catch {
		return false;
	}
}

/**
 * The live WebSocket to /v1/events, with auto-reconnect. The on* callbacks
 * are kept in refs so a reconnecting socket never resubscribes mid-session.
 * Returns the connection state for the LED in the status bar.
 */
export function useLiveEvents(handlers: {
	onFlow: (kind?: string, id?: number) => void;
	onIntercept: () => void;
	onIntruder: () => void;
	/** A WebSocket message was recorded on this flow (backlog: WS history). */
	onWsMessage: (flowId: number) => void;
	/** The active scanner reported progress or a finished scan (backlog). */
	onScanner: () => void;
	/** An out-of-band callback landed on the OAST listener (backlog). */
	onOast: () => void;
	/** The browser extension reported sinks or asked for a page in Repeater
	 * (backlog: MV3 bridge). `kind` is "dom_sinks" or "send_to_repeater". */
	onBrowser: (kind?: string, flowId?: number) => void;
	/** An agent task reported progress or settled (backlog: ADR-20). */
	onAgent: (event?: string, taskId?: number) => void;
}): boolean {
	const [live, setLive] = useState(false);
	const h = useRef(handlers);
	useEffect(() => {
		h.current = handlers;
	});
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
					flow_id?: number;
					event?: string;
					task_id?: number;
				};
				if (msg.type === "flow") h.current.onFlow(msg.kind, msg.id);
				if (msg.type === "intercept") h.current.onIntercept();
				if (msg.type === "intruder") h.current.onIntruder();
				if (msg.type === "ws_message" && msg.flow_id !== undefined) {
					h.current.onWsMessage(msg.flow_id);
				}
				if (msg.type === "scanner") h.current.onScanner();
				if (msg.type === "oast") h.current.onOast();
				if (msg.type === "browser") {
					h.current.onBrowser(msg.kind, msg.flow_id);
				}
				if (msg.type === "agent") {
					h.current.onAgent(msg.event, msg.task_id);
				}
			};
		};
		connect();
		return () => {
			closed = true;
			if (retry !== null) clearTimeout(retry);
			ws?.close();
		};
	}, []);
	return live;
}
