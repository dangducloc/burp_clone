// Reusable agent definitions selected by Chat sessions.

export interface AgentDef {
	id: number;
	name: string;
	description: string;
	system_prompt: string;
	write_enabled: boolean;
	max_rounds: number;
	output_budget_bytes: number;
	created_ms: number;
	updated_ms: number;
}

export interface AgentDefInput {
	name: string;
	description?: string;
	system_prompt: string;
	write_enabled?: boolean;
	max_rounds?: number;
	output_budget_bytes?: number;
}
