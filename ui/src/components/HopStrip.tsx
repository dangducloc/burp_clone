import type { HopView } from "../lib/repeaterTabs";
import { statusKindOf } from "../lib/repeaterTabs";

/**
 * The redirect-chain strip (Burp's numbered Repeater tabs): one chip per hop
 * of the last send that followed redirects. Selecting a chip swaps both
 * Repeater panes to that hop's request/response pair; the chip carries the
 * hop's status once its flow has been fetched.
 */
export function HopStrip({
	hops,
	hopSel,
	cache,
	onSelect,
}: {
	/** The chain's flow ids in order — hop 1 is the request as sent. */
	hops: number[];
	/** Index of the shown hop. */
	hopSel: number;
	/** Fetched hop views keyed by flow id (absent = not fetched yet). */
	cache: Record<number, HopView>;
	onSelect: (i: number) => void;
}) {
	return (
		<div className="rep-hopstrip" role="tablist" aria-label="redirect chain">
			<span className="rep-hop-label">chain</span>
			{hops.map((flowId, i) => {
				const cached = cache[flowId];
				return (
					<button
						key={flowId}
						type="button"
						role="tab"
						aria-selected={i === hopSel}
						title={
							i === 0
								? "hop 1 — your request as sent"
								: `hop ${i + 1} — request rebuilt from the Location header (read-only)`
						}
						className={`rep-hop${i === hopSel ? " is-active" : ""}${cached !== undefined ? ` is-${statusKindOf(cached.status)}` : ""}`}
						onClick={() => onSelect(i)}
					>
						<span className="rep-hop-num">{i + 1}</span>
						{cached !== undefined && (
							<span className="rep-hop-status">{cached.status ?? "—"}</span>
						)}
					</button>
				);
			})}
			<span className="rep-hop-note">
				redirect chain — hop requests are read-only
			</span>
		</div>
	);
}
