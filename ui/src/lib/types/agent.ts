// Multi-step agent task types (post-MVP backlog, ADR-20).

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
