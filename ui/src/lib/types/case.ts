/** Scalar metadata of one linked evidence row. */
export interface CaseEvidence {
	kind:
		| "flow"
		| "oast_interaction"
		| "dom_sink_event"
		| "passive_finding"
		| "repeater_poc";
	evidence_id: number;
	role: "baseline" | "proof" | "retest";
	note: string;
	created_ms: number;
	evidence: Record<string, unknown> | null;
}

export interface FlowRelation {
	id: number;
	investigation_id: number | null;
	from_flow_id: number;
	to_flow_id: number;
	kind: "derived_from" | "retest_of" | "redirected_to";
	created_ms: number;
}

export interface Investigation {
	id: number;
	title: string;
	summary: string;
	severity: "info" | "low" | "medium" | "high" | "critical";
	status: "draft" | "confirmed" | "retested" | "fixed" | "reopened";
	notes: string;
	remediation: string;
	verdict: string;
	created_ms: number;
	updated_ms: number;
}

export interface CaseBundle {
	investigation: Investigation;
	evidence: CaseEvidence[];
	relations: FlowRelation[];
}

export type CaseVerdict = "fixed" | "vulnerable" | "inconclusive";
