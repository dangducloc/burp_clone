// Comparer types (M10).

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
