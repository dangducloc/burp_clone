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

/** One suggested action per typed failure cause (mirrors the engine mapping,
 * Stage 0.4 / I-16; shown as the badge tooltip next to a failed status). */
export function causeHint(cause: string): string {
	switch (cause) {
		case "dns":
			return "Check the hostname and DNS resolution; confirm the target exists.";
		case "connect-refused":
			return "Confirm a service is listening on the target host:port.";
		case "tls-handshake":
			return "Inspect TLS versions/ciphers; consider no-MITM passthrough for this host.";
		case "tls-verify":
			return "Review the certificate chain; trust the CA only if this is intended.";
		case "reset":
			return "The peer reset the connection — check for a WAF, rate limit or keep-alive limit.";
		case "timeout":
			return "Raise the timeout or check network reachability of the target.";
		case "proxy-auth":
			return "Provide the proxy credentials this hop requires.";
		case "oversize":
			return "Raise the response byte cap if the full body is needed.";
		case "malformed":
			return "Inspect the raw bytes — the message did not parse as HTTP.";
		case "upstream-closed-early":
			return "The upstream closed before a complete response — retry or check the server logs.";
		default:
			return "Inspect the error detail and conn_event timeline, then retry.";
	}
}
