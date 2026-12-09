import { useCallback, useEffect, useRef, useState } from "react";
import { Icon } from "../lib/icons";
import type { RTab } from "../lib/repeaterTabs";

interface Props {
	tabs: RTab[];
	activeId: number;
	onSelect: (id: number) => void;
	onClose: (id: number) => void;
	onNew: () => void;
}

/**
 * The Repeater tab bar: a horizontally scrolling strip that stays usable
 * with dozens of tabs. Tabs keep a readable minimum width and the strip
 * actually scrolls — edge arrows appear while more tabs are hidden, the
 * mouse wheel scrolls sideways, the active tab is always scrolled into
 * view (a fresh "Send to Repeater" tab lands at the far end of a full
 * strip), and the tab-list menu shows every tab at once. Middle-click
 * closes a tab, like a browser.
 */
export function RepeaterTabStrip({
	tabs,
	activeId,
	onSelect,
	onClose,
	onNew,
}: Props) {
	const scrollerRef = useRef<HTMLDivElement | null>(null);
	const holderRef = useRef<HTMLSpanElement | null>(null);
	const [menuOpen, setMenuOpen] = useState(false);
	const [can, setCan] = useState({ left: false, right: false });

	/** Which directions still hide tabs (arrows switch on/off accordingly). */
	const update = useCallback(() => {
		const el = scrollerRef.current;
		if (el === null) return;
		const left = el.scrollLeft > 1;
		const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
		setCan((prev) =>
			prev.left === left && prev.right === right ? prev : { left, right },
		);
	}, []);

	// geometry follows tab add/remove and activation; the active tab is also
	// scrolled into view (a fresh "Send to Repeater" tab lands at the far
	// end of a full strip, and a reload can restore a late activeId)
	// biome-ignore lint/correctness/useExhaustiveDependencies: activeId + tab count are the triggers
	useEffect(() => {
		update();
		scrollerRef.current
			?.querySelector('[aria-selected="true"]')
			?.scrollIntoView({ block: "nearest", inline: "nearest" });
	}, [activeId, tabs.length, update]);

	// the scrollbar is hidden, so the vertical wheel scrolls the strip
	useEffect(() => {
		const el = scrollerRef.current;
		if (el === null) return;
		const onWheel = (e: WheelEvent) => {
			if (e.deltaY === 0) return;
			e.preventDefault();
			el.scrollLeft += e.deltaY + e.deltaX;
		};
		el.addEventListener("wheel", onWheel, { passive: false });
		return () => el.removeEventListener("wheel", onWheel);
	}, []);

	// geometry also changes without a scroll event (window resize)
	useEffect(() => {
		const el = scrollerRef.current;
		if (el === null || typeof ResizeObserver === "undefined") return;
		const ro = new ResizeObserver(update);
		ro.observe(el);
		return () => ro.disconnect();
	}, [update]);

	// any pointer-down outside the holder dismisses the tab menu
	useEffect(() => {
		if (!menuOpen) return;
		const onDown = (e: PointerEvent) => {
			if (holderRef.current?.contains(e.target as Node)) return;
			setMenuOpen(false);
		};
		document.addEventListener("pointerdown", onDown);
		return () => document.removeEventListener("pointerdown", onDown);
	}, [menuOpen]);

	// the menu opens with the active tab's row in view, even far down a long list
	useEffect(() => {
		if (!menuOpen) return;
		holderRef.current
			?.querySelector(".rep-tabs-row.is-active")
			?.scrollIntoView({ block: "nearest" });
	}, [menuOpen]);

	const nudge = useCallback((dir: -1 | 1) => {
		const el = scrollerRef.current;
		if (el === null) return;
		const smooth = !window.matchMedia("(prefers-reduced-motion: reduce)")
			.matches;
		el.scrollBy({
			left: dir * Math.max(240, el.clientWidth * 0.8),
			behavior: smooth ? "smooth" : "auto",
		});
	}, []);

	return (
		<div className="rep-tabbar">
			<button
				type="button"
				className={`rep-tab-nav${can.left ? "" : " is-off"}`}
				aria-label="Scroll tabs left"
				disabled={!can.left}
				onClick={() => nudge(-1)}
			>
				<Icon name="chevronLeft" size={12} />
			</button>
			<div
				className="rep-tabstrip"
				role="tablist"
				aria-label="repeater tabs"
				ref={scrollerRef}
				onScroll={update}
			>
				{tabs.map((t) => (
					<div
						key={t.id}
						className={t.id === activeId ? "rep-tab is-active" : "rep-tab"}
					>
						<button
							type="button"
							role="tab"
							aria-selected={t.id === activeId}
							className="rep-tab-title"
							title={t.notes ?? t.name}
							onClick={() => onSelect(t.id)}
							// middle-click closes; preventDefault stops the browser's
							// autoscroll from starting first
							onMouseDown={(e) => {
								if (e.button === 1) e.preventDefault();
							}}
							onAuxClick={(e) => {
								if (e.button === 1) onClose(t.id);
							}}
						>
							{t.name}
						</button>
						{t.scheme !== undefined && (
							<span className={`rep-tab-scheme is-${t.scheme}`}>
								{t.scheme}
							</span>
						)}
						<button
							type="button"
							className="rep-tab-close"
							aria-label={`Close tab ${t.name}`}
							title="close tab"
							onClick={() => onClose(t.id)}
						>
							<Icon name="x" size={10} />
						</button>
					</div>
				))}
			</div>
			<button
				type="button"
				className={`rep-tab-nav${can.right ? "" : " is-off"}`}
				aria-label="Scroll tabs right"
				disabled={!can.right}
				onClick={() => nudge(1)}
			>
				<Icon name="chevronRight" size={12} />
			</button>
			<span className="rep-tabs-holder" ref={holderRef}>
				<button
					type="button"
					className="rep-tab-list"
					aria-haspopup="menu"
					aria-expanded={menuOpen}
					aria-label={`All tabs (${tabs.length})`}
					title="all tabs"
					onClick={() => setMenuOpen(!menuOpen)}
					onKeyDown={(e) => {
						if (e.key === "Escape") setMenuOpen(false);
					}}
				>
					<Icon name="chevronsUpDown" size={11} />
					<span className="rep-tab-count">{tabs.length}</span>
				</button>
				{menuOpen && (
					<div className="menu rep-tabs-menu" role="menu">
						{tabs.map((t) => (
							<div
								key={t.id}
								className={
									t.id === activeId ? "rep-tabs-row is-active" : "rep-tabs-row"
								}
								role="none"
							>
								<button
									type="button"
									role="menuitem"
									title={t.notes ?? t.name}
									onClick={() => {
										setMenuOpen(false);
										onSelect(t.id);
									}}
								>
									<span
										className="rep-tabs-dot"
										aria-hidden={t.id === activeId ? undefined : true}
										data-on={t.id === activeId ? "1" : undefined}
									/>
									<span className="rep-tabs-name">{t.name}</span>
									{t.scheme !== undefined && (
										<span className={`rep-tab-scheme is-${t.scheme}`}>
											{t.scheme}
										</span>
									)}
								</button>
								<button
									type="button"
									className="rep-tab-close"
									aria-label={`Close tab ${t.name}`}
									title="close tab"
									onClick={() => onClose(t.id)}
								>
									<Icon name="x" size={10} />
								</button>
							</div>
						))}
					</div>
				)}
			</span>
			<button
				type="button"
				className="rep-tab-new"
				aria-label="New tab"
				title="new tab"
				onClick={onNew}
			>
				<Icon name="plus" size={12} />
			</button>
		</div>
	);
}
