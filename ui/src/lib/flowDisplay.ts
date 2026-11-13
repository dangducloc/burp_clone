// Small display helpers shared by the History list and its detail panes.
import type { FlowRow } from "./types";

/** Fixed row height of the virtualized History list (px). */
export const ROW_H = 24;

/** Status column color: 2xx green, 3xx muted, 4xx orange, 5xx red. */
export function statusColor(flow: FlowRow): string {
	if (flow.state === "error" || flow.state === "aborted") return "var(--red)";
	if (flow.status === null) return "var(--text2)";
	if (flow.status < 300) return "var(--green)";
	if (flow.status < 400) return "var(--text2)";
	if (flow.status < 500) return "var(--orange)";
	return "var(--red)";
}
