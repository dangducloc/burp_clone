/**
 * Shared React hooks: theme persistence and the live engine connection.
 */

import { useEffect, useRef, useState } from "react";
import { api } from "./api";
import type { ScopeRule } from "./types";

export type Theme = "light" | "dark";

/**
 * The scope rules, fetched once per mount for informational status counts.
 * Scope verdicts themselves come from the engine, never a UI approximation.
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
 * Coalesces a burst of flow events into one refresh: a page load can emit
 * dozens of events and each one used to refetch the entire History list.
 * Done ids travel along so a selected flow's final state can be pulled.
 */
export function useFlowEvents(): {
	flowEvent: { seq: number; doneIds: number[] };
	onFlow: (kind?: string, id?: number) => void;
} {
	const [flowEvent, setFlowEvent] = useState<{
		seq: number;
		doneIds: number[];
	}>({ seq: 0, doneIds: [] });
	const pending = useRef<{ seq: number; doneIds: number[] }>({
		seq: 0,
		doneIds: [],
	});
	const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
	useEffect(
		() => () => {
			if (timer.current !== null) clearTimeout(timer.current);
		},
		[],
	);
	const onFlow = useCallback((kind?: string, id?: number) => {
		pending.current.seq += 1;
		if (kind === "done" && id !== undefined) pending.current.doneIds.push(id);
		if (timer.current !== null) clearTimeout(timer.current);
		timer.current = setTimeout(() => {
			timer.current = null;
			setFlowEvent({ ...pending.current });
			pending.current.doneIds = [];
		}, 100);
	}, []);
	return { flowEvent, onFlow };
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
	/** A WS Repeater session opened, received a frame or closed (Stage 5.3). */
	onWsRepeater: (event: string, sessionId?: number) => void;
	/** An out-of-band callback landed on the OAST listener (backlog). */
	onOast: () => void;
	/** The browser extension reported sinks or asked for a page in Repeater
	 * (backlog: MV3 bridge). `kind` is "dom_sinks" or "send_to_repeater". */
	onBrowser: (kind?: string, flowId?: number) => void;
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
				if (msg.type === "ws_repeater") {
					h.current.onWsRepeater(msg.event ?? "", msg.id);
				}
				if (msg.type === "oast") h.current.onOast();
				if (msg.type === "browser") {
					h.current.onBrowser(msg.kind, msg.flow_id);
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
