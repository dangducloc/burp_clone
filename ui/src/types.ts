export interface FlowRow {
	id: number;
	ts_ms: number;
	duration_ms: number | null;
	source: string;
	state: "pending" | "complete" | "aborted" | "error";
	error: string | null;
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

export interface MrrRule {
	id: number;
	target: "request" | "response" | "header" | "body";
	regex: string;
	replacement: string;
	order_index: number;
	enabled: 0 | 1;
}

export interface InterceptItem {
	id: number;
	kind: "request" | "response";
	meta: Record<string, unknown>;
	length: number;
	ts: number;
}

export interface InterceptItemDetail {
	id: number;
	kind: "request" | "response";
	meta: Record<string, unknown>;
	raw_b64: string;
}

export interface RepeaterSendResult {
	flow_id: number;
	status: number | null;
	res_b64: string;
	hops: number[];
}

export interface DecodeResult {
	output_b64: string;
	json: unknown;
}

export type IntruderMode = "sniper" | "pitchfork";

export type IntruderJobState =
	| "running"
	| "paused"
	| "done"
	| "cancelled"
	| "error";

export interface IntruderJob {
	id: number;
	ts_ms: number;
	state: IntruderJobState;
	mode: IntruderMode;
	scheme: "http" | "https";
	host: string;
	port: number;
	method: string;
	target: string;
	template_b64: string;
	positions: number;
	payload_count: number;
	config: string;
	processors: string;
	payloads: string;
	match_pattern: string;
	total: number;
	completed: number;
	matched: number;
	baseline_status: number | null;
	baseline_len: number | null;
	error: string | null;
}

export interface IntruderResult {
	id: number;
	job_id: number;
	seq: number;
	position: number;
	payload: string;
	flow_id: number | null;
	status: number | null;
	res_len: number;
	diff: number | null;
	matched: 0 | 1;
	extracted: string | null;
	error: string | null;
	ts_ms: number;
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
