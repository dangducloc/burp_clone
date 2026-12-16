import { useCallback, useRef, useState } from "react";
import { api } from "./api";
import type { FlowSummary, HistoryFilters } from "./types";

/** A bounded live window; History appends the next page on demand. */
export const PAGE_LIMIT = 500;

/**
 * Loads History as scalar pages instead of repeatedly fetching 10,000 rows.
 * Non-search pages use the stable keyset; FTS pages keep an offset cursor.
 */
export function useHistoryPages(filters: HistoryFilters) {
	const [flows, setFlows] = useState<FlowSummary[]>([]);
	const [total, setTotal] = useState(0);
	const [canLoadMore, setCanLoadMore] = useState(false);
	const pageCursor = useRef<{ ts: number; id: number } | null>(null);
	const loadingPage = useRef(false);

	const refresh = useCallback(async () => {
		const params: Record<string, string> = { limit: String(PAGE_LIMIT) };
		if (filters.q) params.q = filters.q;
		if (filters.source) params.source = filters.source;
		if (filters.inScope) params.in_scope = filters.inScope;
		const data = await api.listFlows(params);
		setFlows(data.flows);
		setTotal(data.total);
		setCanLoadMore(data.flows.length === PAGE_LIMIT);
		const last = data.flows.at(-1);
		pageCursor.current = last ? { ts: last.ts_ms, id: last.id } : null;
	}, [filters]);

	const loadMore = useCallback(async () => {
		if (!canLoadMore || loadingPage.current) return;
		loadingPage.current = true;
		try {
			const params: Record<string, string> = { limit: String(PAGE_LIMIT) };
			if (filters.q) {
				params.q = filters.q;
				params.offset = String(flows.length);
			} else {
				if (filters.source) params.source = filters.source;
				if (filters.inScope) params.in_scope = filters.inScope;
				if (pageCursor.current !== null) {
					params.before_ts = String(pageCursor.current.ts);
					params.before_id = String(pageCursor.current.id);
				}
			}
			const data = await api.listFlows(params);
			setFlows((prev) => {
				const seen = new Set(prev.map((flow) => flow.id));
				return [...prev, ...data.flows.filter((flow) => !seen.has(flow.id))];
			});
			setCanLoadMore(data.flows.length === PAGE_LIMIT);
			const last = data.flows.at(-1);
			if (last) pageCursor.current = { ts: last.ts_ms, id: last.id };
		} finally {
			loadingPage.current = false;
		}
	}, [canLoadMore, filters, flows.length]);

	return { flows, total, canLoadMore, refresh, loadMore };
}
