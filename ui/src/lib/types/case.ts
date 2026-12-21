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
	/** Compatibility field — the structured current verdict is `CaseBundle.verdict`. */
	verdict: string;
	created_ms: number;
	updated_ms: number;
}

/** One structured verdict record (history row, Stage 2.1). */
export interface CaseVerdictRecord {
	id?: number;
	verdict: string;
	verdict_source: "rule" | "operator" | "legacy";
	rule_id: string | null;
	rule_version: number | null;
	verdict_reason: string;
	verified_by: string;
	environment_fingerprint?: string;
	invalidated_ms?: number | null;
	stale?: boolean;
	stale_reason?: string;
	legacy?: boolean;
	verdict_ms?: number;
}

export interface CaseBundle {
	investigation: Investigation;
	evidence: CaseEvidence[];
	relations: FlowRelation[];
	/** Current conclusion with provenance (null when none recorded). */
	verdict: CaseVerdictRecord | null;
}

/** Values an operator override may set (legacy `vulnerable` maps to `draft`). */
export type CaseVerdict =
	| "draft"
	| "confirmed"
	| "inconclusive"
	| "fixed"
	| "changed"
	| "vulnerable";
