import { useCallback, useEffect, useState } from "react";
import { fetchHop, type HopView } from "./repeaterTabs";

/**
 * Session cache of fetched redirect-hop views, keyed by flow id (Repeater
 * redirect chains). The shown hop is fetched automatically — which also
 * covers a chain restored from localStorage or reached by switching tabs;
 * `ensure` prefetches the whole chain after a send (chips show statuses).
 * A failed fetch leaves the cache empty, so re-selecting the chip retries.
 */
export function useHopViews(shownFlowId: number | undefined) {
	const [cache, setCache] = useState<Record<number, HopView>>({});

	useEffect(() => {
		if (shownFlowId === undefined || cache[shownFlowId] !== undefined) return;
		let stale = false;
		fetchHop(shownFlowId)
			.then((v) => {
				if (!stale && v !== null)
					setCache((prev) => ({ ...prev, [shownFlowId]: v }));
			})
			.catch(() => {});
		return () => {
			stale = true;
		};
	}, [shownFlowId, cache]);

	const ensure = useCallback(
		(flowId: number) => {
			if (cache[flowId] !== undefined) return;
			fetchHop(flowId)
				.then((v) => {
					if (v !== null) setCache((prev) => ({ ...prev, [flowId]: v }));
				})
				.catch(() => {});
		},
		[cache],
	);

	return { cache, ensure };
}
