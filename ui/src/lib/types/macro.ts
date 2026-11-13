// Login macro types (M10).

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
