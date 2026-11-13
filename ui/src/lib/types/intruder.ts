// Intruder types (M9).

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
