// The POC hand-off (ADR-24): the engine parks proof-of-concept requests in
// the project database (the MCP server writes them from its own process), and
// the Repeater picks them up as new tabs.
//
// The poll only runs while the Repeater is open, and it claims what it takes
// — a POC is handed to exactly one tab.
import { useEffect, useRef } from "react";
import { api } from "./api";
import type { RepeaterPoc } from "./types";

/** How often the engine is asked for parked POCs. */
const POLL_MS = 2000;

/**
 * Hands every parked POC to `onPoc` as it arrives.
 * @param onPoc - called once per POC, with the exact request bytes
 */
export function useRepeaterPocs(onPoc: (poc: RepeaterPoc) => void): void {
	const handler = useRef(onPoc);
	handler.current = onPoc;
	useEffect(() => {
		let stopped = false;
		const tick = async () => {
			try {
				const { pocs } = await api.claimRepeaterPocs();
				if (stopped) return;
				for (const poc of pocs) handler.current(poc);
			} catch {
				// the engine may be restarting — the next tick tries again
			}
		};
		void tick();
		const timer = setInterval(() => void tick(), POLL_MS);
		return () => {
			stopped = true;
			clearInterval(timer);
		};
	}, []);
}
