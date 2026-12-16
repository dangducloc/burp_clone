// Small display helpers shared by the History list and its detail panes.
import type { FlowRow } from "./types";

/** Fixed row height of the virtualized History list (px). */
export const ROW_H = 24;

/** Status column color: 2xx green, 3xx muted, 4xx orange, 5xx red. */
export function statusColor(
	flow: Pick<FlowRow, "state" | "status"> | number,
): string {
	const state = typeof flow === "number" ? "complete" : flow.state;
	const status = typeof flow === "number" ? flow : flow.status;
	if (state === "error" || state === "aborted") return "var(--red)";
	if (status === null) return "var(--text2)";
	if (status < 300) return "var(--green)";
	if (status < 400) return "var(--text2)";
	if (status < 500) return "var(--orange)";
	return "var(--red)";
}
