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

/** A generated OAST payload URL (backlog: out-of-band interactions). */
export interface OastPayload {
	id: number;
	token: string;
	url: string;
	note: string;
	label: string;
	flow_id: number | null;
	ts_ms: number;
}

/** One callback that landed on the OAST listener. */
export interface OastInteraction {
	id: number;
	token: string;
	token_id: number | null;
	known: boolean;
	ts_ms: number;
	remote_addr: string;
	method: string;
	path: string;
	host_header: string;
	headers: { name: string; value: string }[];
	body_b64: string;
	body_text: string | null;
	body_len: number;
	truncated: boolean;
}

/** One insertion point of a scan plan (backlog: active scanner). */
export interface ScanPoint {
	id: string;
	location: "query" | "body" | "json" | "header";
	name: string;
	original: string;
}

export interface ScanPlan {
	total: number;
	baseline: number;
	hash: string;
	checks: string[];
	target: {
		scheme: "http" | "https";
		host: string;
		port: number;
		method: string;
		target: string;
	};
	points: ScanPoint[];
	step_count: number;
	steps: { seq: number; point_id: string; check_id: string; payload: string }[];
}

export type ScanSeverity = "low" | "medium" | "high";

/** One multi-step agent task (post-MVP backlog, ADR-20). */
export interface AgentTask {
	id: number;
	goal: string;
	status: "pending" | "running" | "done" | "error" | "cancelled";
	steps_used: number;
	step_limit: number;
	result: string | null;
	error: string | null;
	usage: {
		promptTokens: number;
		completionTokens: number;
		rounds: number;
	} | null;
	created_ms: number;
	finished_ms: number | null;
}

/** One journal entry of an agent task run. */
export interface AgentStep {
	id: number;
	task_id: number;
	idx: number;
	kind: "tool-call" | "tool-result" | "report";
	name: string | null;
	content: string;
	ts_ms: number;
}

export interface ScanJob {
	id: number;
	ts_ms: number;
	state: "running" | "done" | "cancelled" | "error";
	flow_id: number | null;
	scheme: string;
	host: string;
	port: number;
	method: string;
	target: string;
	plan_hash: string;
	checks: string[];
	points: ScanPoint[];
	config: Record<string, unknown>;
	total: number;
	completed: number;
	finding_count: number;
	baseline_status: number | null;
	baseline_len: number | null;
	error: string | null;
}

export interface ScanFinding {
	id: number;
	job_id: number;
	ts_ms: number;
	check_id: string;
	severity: ScanSeverity;
	title: string;
	point: string;
	payload: string;
	flow_id: number | null;
	evidence: string;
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
	ts_ms: number;
	payload_b64: string;
	/** Convenience view; null for binary frames or invalid UTF-8. */
	text: string | null;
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

export type IntruderMode = "sniper" | "pitchfork" | "clusterbomb";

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

export interface MacroExtraction {
	name: string;
	pattern: string;
}

export interface Macro {
	id: number;
	ts_ms: number;
	name: string;
	request_b64: string;
	extractions: MacroExtraction[];
	tokens: Record<string, string>;
	last_run_ms: number | null;
	last_status: number | null;
	last_error: string | null;
	notes: string;
}

export interface MacroRunResult {
	macro: Macro;
	tokens: Record<string, string>;
	missing: string[];
	flow_id: number;
	status: number | null;
}

export interface MacroResolveResult {
	raw_b64: string;
	tokens: Record<string, string>;
	missing: string[];
	used: string[];
	runs: {
		macro_id: number;
		flow_id: number;
		status: number | null;
		tokens: Record<string, string>;
		missing: string[];
	}[];
}

export interface SitemapFile {
	method: string;
	target: string;
	path: string;
	query: string;
	params: string[];
	count: number;
	last_ts: number;
	statuses: number[];
}

export interface SitemapNode {
	segment: string;
	path: string;
	children: SitemapNode[];
	files: SitemapFile[];
}

export interface SitemapHost {
	scheme: string;
	host: string;
	port: number;
	count: number;
	last_ts: number;
	files: SitemapFile[];
	nodes: SitemapNode[];
}

export interface Sitemap {
	hosts: SitemapHost[];
	flows: number;
}

export interface CompareRow {
	type: "same" | "changed" | "only-a" | "only-b";
	a: string | null;
	b: string | null;
	a_index: number | null;
	b_index: number | null;
}

export interface CompareSummary {
	equal: boolean;
	a_lines: number;
	b_lines: number;
	same: number;
	changed: number;
	only_a: number;
	only_b: number;
	truncated: boolean;
}

export interface CompareResult {
	rows: CompareRow[];
	summary: CompareSummary;
}

/** Toolbar-side history query controls shared by App and HistoryTab. */
export interface HistoryFilters {
	q: string;
	source: string;
	inScope: string;
}

// ---- chat (M8 read-only, M11 write-capable) ------------------------------

export interface ChatSession {
	id: number;
	created_ms: number;
	title: string;
	/** M11: "write" unlocks the send_request tool for this session. */
	mode: "readonly" | "write";
	/** Approved sends so far (counts against write_limit). */
	write_used: number;
	/** Max approved sends per session (engine-enforced budget). */
	write_limit: number;
}

/** What a confirmation card shows: the exact bytes about to be sent. */
export interface ChatConfirmationPreview {
	requestLine: string;
	host: string;
	scheme: string;
	port: number | undefined;
	head: string;
}

export interface ChatConfirmation {
	id: string;
	hash: string;
	preview: ChatConfirmationPreview;
}

export interface ChatToolCall {
	id: string;
	name: string;
	input: unknown;
	bytes: number;
}

export interface ChatUsage {
	promptTokens: number;
	completionTokens: number;
}

export interface ChatMessage {
	id: number;
	ts_ms: number;
	role: "user" | "assistant";
	content: string;
	tool_calls: ChatToolCall[];
	usage: ChatUsage | null;
	pinned_flow_ids: number[];
}

export interface ChatProviderInfo {
	configured: boolean;
	id?: string;
	model?: string;
}

/** One SSE frame of a chat run (mirrors the engine's ChatEvent). */
export type ChatStreamEvent =
	| { type: "start"; userMessageId: number }
	| { type: "round"; round: number }
	| { type: "delta"; text: string }
	| { type: "tool-call"; id: string; name: string; input: unknown }
	| { type: "tool-result"; id: string; name: string; bytes: number }
	| {
			type: "confirmation-request";
			id: string;
			toolCallId: string;
			hash: string;
			preview: ChatConfirmationPreview;
	  }
	| {
			type: "done";
			messageId: number;
			usage: ChatUsage;
			toolCalls: ChatToolCall[];
			rounds: number;
	  }
	| { type: "error"; code?: string; message: string };
