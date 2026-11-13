import { Icon } from "../lib/icons";
import type { TabName } from "../lib/router";
import type { HistoryFilters } from "../lib/types";
import { Dropdown } from "./Dropdown";

/**
 * The top toolbar: view title, History query controls, browser/project
 * actions and the theme switch. Extracted from App.tsx so no file crosses the
 * 400-line rule; all state stays in App and arrives as props.
 */
export function Toolbar({
	tab,
	title,
	filters,
	onFiltersChange,
	theme,
	onToggleTheme,
	sidebarOpen,
	onToggleSidebar,
	toggleRef,
	onOpenBrowser,
	fileRef,
	onImportFile,
}: {
	tab: TabName;
	title: string;
	filters: HistoryFilters;
	onFiltersChange: (filters: HistoryFilters) => void;
	theme: string;
	onToggleTheme: () => void;
	sidebarOpen: boolean;
	onToggleSidebar: () => void;
	toggleRef: React.Ref<HTMLButtonElement>;
	onOpenBrowser: () => void;
	fileRef: React.RefObject<HTMLInputElement | null>;
	onImportFile: (file: File) => void;
}) {
	return (
		<div className="toolbar">
			{/* sidebar opener: always visible on the sm drawer (the
			 * sidebar's own toggle is off-canvas when it is closed) and
			 * on wider windows whenever the sidebar is collapsed */}
			<button
				type="button"
				ref={toggleRef}
				className="icon-btn drawer-toggle"
				aria-label="Toggle sidebar"
				aria-expanded={sidebarOpen}
				title="Toggle sidebar"
				onClick={onToggleSidebar}
			>
				<Icon name="sidebar" size={15} />
			</button>
			<span className="view-title">{title}</span>
			<span className="view-subtitle">burpclone</span>
			{tab === "history" && (
				<>
					<input
						className="search"
						placeholder="search (FTS)…"
						value={filters.q}
						onChange={(e) => onFiltersChange({ ...filters, q: e.target.value })}
					/>
					<Dropdown
						label="all sources"
						value={filters.source}
						isFiltering={filters.source !== ""}
						items={[
							["", "all sources"],
							["proxy", "proxy"],
							["import", "import"],
							["repeater", "repeater"],
							["intruder", "intruder"],
							["macro", "macro"],
						]}
						onPick={(key) => onFiltersChange({ ...filters, source: key })}
					/>
					<Dropdown
						label="all scope"
						value={filters.inScope}
						isFiltering={filters.inScope !== ""}
						items={[
							["", "all scope"],
							["1", "in scope"],
							["0", "out of scope"],
						]}
						onPick={(key) => onFiltersChange({ ...filters, inScope: key })}
					/>
				</>
			)}
			<span className="rep-spacer" />
			{tab === "history" && (
				<button
					type="button"
					onClick={onOpenBrowser}
					title="open the managed browser"
				>
					<Icon name="browser" size={13} />
					<span className="tb-label">Open Browser</span>
				</button>
			)}
			{/* Burp-style "save project to disk": the browser's download
				dialog picks the location; the engine streams a snapshot that
				carries every flow, body and finding in one file */}
			<a
				className="tb-btn"
				href="/v1/project/export"
				download
				title="save the whole project (flows + bodies) to a snapshot file"
			>
				<Icon name="save" size={13} />
				<span className="tb-label">Save project</span>
			</a>
			{/* ...and the merge counterpart: pick a snapshot, its flows
				join the live project without deleting anything */}
			<input
				ref={fileRef}
				type="file"
				accept=".sqlite,.sqlite3,application/x-sqlite3"
				hidden
				onChange={(e) => {
					const file = e.target.files?.[0];
					if (file !== undefined) onImportFile(file);
					e.target.value = "";
				}}
			/>
			<button
				type="button"
				title="load a project snapshot file; its flows are merged into this project"
				onClick={() => fileRef.current?.click()}
			>
				<Icon name="load" size={13} />
				<span className="tb-label">Load project</span>
			</button>
			<div className="segmented">
				<button
					type="button"
					aria-pressed={theme === "light"}
					aria-label="light theme"
					title="light theme"
					onClick={() => theme !== "light" && onToggleTheme()}
				>
					<Icon name="sun" size={13} />
				</button>
				<button
					type="button"
					aria-pressed={theme === "dark"}
					aria-label="dark theme"
					title="dark theme"
					onClick={() => theme !== "dark" && onToggleTheme()}
				>
					<Icon name="moon" size={13} />
				</button>
			</div>
		</div>
	);
}
