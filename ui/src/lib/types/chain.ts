/** Chain types (Phase 3 Stage 4/5): the operator queue + one-screen display.
 * Metadata only — request bytes never leave the engine. */

export interface ChainContract {
	version: number;
	target: string;
	scope: string | null;
	mode: "lab" | "client";
	read_allowlist: string[];
	write_allowlist: string[];
	probe_allowlist: string[];
	deny_routes: string[];
	write_budget: number;
	probe_budget: number;
	max_steps: number;
	max_sends: number;
	max_wall_ms: number;
	expires_ms: number;
	lab_targets: string[];
}

export interface ChainStep {
	id: number;
	step_id: string;
	kind: "observe" | "derive" | "send" | "compare" | "attach" | "verdict";
	status:
		| "pending"
		| "intent"
		| "complete"
		| "failed"
		| "aborted"
		| "refused"
		| "unknown";
	params: Record<string, unknown>;
	result: Record<string, unknown> | null;
	flow_id: number | null;
	error: string | null;
}

export interface ChainRunHeader {
	id: number;
	status:
		| "pending-approval"
		| "approved"
		| "running"
		| "completed"
		| "cancelled"
		| "denied"
		| "expired"
		| "needs-resolution";
	contract: ChainContract;
	contract_hash: string;
	plan_hash: string;
	actor: string;
	approval_channel: "ui" | "cli" | null;
	approval_ref: string | null;
	approved_ms: number | null;
	created_ms: number;
	expires_at_ms: number;
	sends_used: number;
	write_used: number;
	probe_used: number;
}

export interface ChainDetail {
	run: ChainRunHeader;
	steps: ChainStep[];
}

/** One queue row (GET /v1/chains) — the detail is a second call. */
export interface ChainQueueRow {
	id: number;
	status: ChainRunHeader["status"];
	actor: string;
	contract_hash: string;
	plan_hash: string;
	approval_channel: "ui" | "cli" | null;
	approval_ref: string | null;
	created_ms: number;
	expires_at_ms: number;
	sends_used: number;
	write_used: number;
	probe_used: number;
	step_count: number;
	steps_pending: number;
	steps_unknown: number;
	steps_refused: number;
}

/** The hashes the operator reviewed — an approval binds both (Stage 5). */
export interface ChainApprovalInput {
	contract_hash: string;
	plan_hash: string;
	approver_ref: string;
	channel: "ui";
}

/** Step resolution of an unknown chain step (crash recovery, audited). */
export type ChainResolution = "succeeded" | "failed" | "abort";
