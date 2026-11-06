/**
 * Shared React hooks: theme persistence and the live engine connection.
 */

import { useEffect, useRef, useState } from "react";
import { api } from "./api";

export type Theme = "light" | "dark";

/**
 * Theme: "light" default, persisted; applied to <html data-theme> so the
 * CSS variable overrides and native widgets (color-scheme) both follow.
 */
export function useTheme(): [Theme, () => void] {
	const [theme, setTheme] = useState<Theme>(() =>
		localStorage.getItem("theme") === "dark" ? "dark" : "light",
	);
	useEffect(() => {
		if (theme === "dark") {
			document.documentElement.dataset.theme = "dark";
		} else {
			delete document.documentElement.dataset.theme;
		}
		try {
			localStorage.setItem("theme", theme);
		} catch {
			// storage unavailable — theme just doesn't persist
		}
	}, [theme]);
	return [theme, () => setTheme((t) => (t === "dark" ? "light" : "dark"))];
}

/**
 * The live WebSocket to /v1/events, with auto-reconnect. The on* callbacks
 * are kept in refs so a reconnecting socket never resubscribes mid-session.
 * Returns the connection state for the LED in the header.
 */
export function useLiveEvents(handlers: {
	onFlow: (kind?: string, id?: number) => void;
	onIntercept: () => void;
	onIntruder: () => void;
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
				};
				if (msg.type === "flow") h.current.onFlow(msg.kind, msg.id);
				if (msg.type === "intercept") h.current.onIntercept();
				if (msg.type === "intruder") h.current.onIntruder();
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
