// Flow, browser, scope, rules, intercept, repeater and decoder types.
// Re-exported from ./index so `import { … } from "./types"` keeps working.

export interface FlowRow {
	id: number;
	ts_ms: number;
	duration_ms: number | null;
	source: string;
	state: "pending" | "complete" | "aborted" | "error";
	error: string | null;
	/** Typed failure cause (Stage 0.4, I-16); null unless the exchange failed. */
	cause: string | null;
	fidelity: "raw" | "reconstructed";
	in_scope: 0 | 1;
	scheme: string;
	host: string;
	port: number;
	method: string;
	target: string;
	http_version: string | null;
	status: number | null;
	req_content_type: string | null;
	res_content_type: string | null;
	req_body_len: number;
	res_body_len: number;
	res_body_truncated: 0 | 1;
	tls_info: string | null;
	tags: string;
	notes: string;
	parent_flow_id: number | null;
}

export interface FlowDetail extends FlowRow {
	req_head_b64: string;
	res_head_b64: string | null;
}

/** Scalar list metadata returned by History/Comparer/Sitemap. */
export type FlowSummary = Omit<FlowRow, "tls_info" | "tags" | "notes">;

/** A DOM sink hit reported by the browser extension (backlog: MV3 bridge). */
export interface DomSinkEvent {
	id: number;
	ts_ms: number;
	sink: string;
	target: string;
	page_url: string;
	frame_url: string;
	value: string;
	value_len: number;
	truncated: boolean;
	flow_id: number | null;
}

/** One WebSocket message of an upgraded flow (backlog: WS history). */
export interface WsMessage {
	id: number;
	direction: "client_to_server" | "server_to_client";
	opcode: number;
	opcode_name: string;
	size: number;
	/** Why the stored payload is not exactly the wire bytes (truncated, ...). */
	note: string | null;
	/** What reached the peer: forwarded, edited by intercept/rule, or dropped. */
	disposition?: "forwarded" | "edited" | "dropped";
	via?: "intercept" | "rule" | null;
	ts_ms: number;
	payload_b64: string;
	/** Convenience view; null for binary frames or invalid UTF-8. */
	text: string | null;
	/** Present when edited/dropped: what the peer would have received. */
	original_payload_b64?: string | null;
	original_text?: string | null;
}

export interface BrowserTab {
	targetId: string;
	url: string;
	title: string;
}

export interface BrowserEvent {
	id: number;
	ts_ms: number;
	kind: "correlation" | "nav_blocked";
	flow_id: number | null;
	tab_id: string | null;
	frame_id: string | null;
	initiator: string | null;
	resource_type: string | null;
	request_id: string | null;
	url: string | null;
	confidence: number;
}

export interface ScopeRule {
	id: number;
	kind: "include" | "exclude";
	host_regex: string;
	path_regex: string | null;
	enabled: 0 | 1;
	note: string;
}

export type MrrRuleTarget =
	| "request"
	| "response"
	| "header"
	| "body"
	| "ws_client_to_server"
	| "ws_server_to_client";

export interface MrrRule {
	id: number;
	target: MrrRuleTarget;
	regex: string;
	replacement: string;
	order_index: number;
	enabled: 0 | 1;
}

export interface InterceptItem {
	id: number;
	kind: "request" | "response" | "ws_message";
	meta: Record<string, unknown>;
	length: number;
	ts: number;
}

export interface InterceptItemDetail {
	id: number;
	kind: "request" | "response" | "ws_message";
	meta: Record<string, unknown>;
	opcode?: number | null;
	raw_b64: string;
}

export interface RepeaterSendResult {
	flow_id: number;
	status: number | null;
	/** First-hop request bytes after macro resolution, if macros were used. */
	req_b64: string;
	res_b64: string;
	hops: number[];
}

/** A proof-of-concept request parked for the Repeater (ADR-24). */
export interface RepeaterPoc {
	id: number;
	name: string;
	scheme: string;
	port: number | null;
	host: string;
	target: string;
	method: string;
	notes: string;
	flow_id: number | null;
	/** The exact request bytes (head + body), base64-encoded. */
	request_b64: string;
}

export interface DecodeResult {
	output_b64: string;
	json: unknown;
}

export interface FlowEvent {
	type: "flow" | "conn_event" | "intercept" | "intruder" | "hello";
	kind?: "new" | "done";
	id?: number;
	host?: string;
	status?: number | null;
	job_id?: number;
	state?: string;
}

/** Toolbar-side history query controls shared by App and HistoryTab. */
export interface HistoryFilters {
	q: string;
	source: string;
	inScope: string;
}
