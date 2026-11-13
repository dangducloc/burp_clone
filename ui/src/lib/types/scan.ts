// Active-scanner types (post-MVP backlog).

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
