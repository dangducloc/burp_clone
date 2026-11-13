import { Icon, type IconName } from "../lib/icons";
import type { TabName } from "../lib/router";

/** The left navigation: grouped like Burp's tool tree but flatter —
 * every entry is one click away, no dropdowns in the sidebar itself. */
const NAV_GROUPS: {
	title: string;
	items: [TabName, string, IconName][];
}[] = [
	{
		title: "Proxy",
		items: [
			["history", "History", "history"],
			["intercept", "Intercept", "intercept"],
		],
	},
	{
		title: "Send",
		items: [
			["repeater", "Repeater", "repeater"],
			["intruder", "Intruder", "intruder"],
			["scanner", "Scanner", "gauge"],
		],
	},
	{
		title: "Tools",
		items: [
			["decoder", "Decoder", "decoder"],
			["rules", "Match & Replace", "replace"],
			["macros", "Macros", "macros"],
			["comparer", "Comparer", "comparer"],
			["sitemap", "Sitemap", "sitemap"],
			["oast", "OAST", "alert"],
		],
	},
	{
		title: "Project",
		items: [
			["browser", "Browser", "browser"],
			["scope", "Scope", "scope"],
		],
	},
	{
		title: "Assistant",
		items: [
			["agent", "Agent", "agent"],
			["chat", "Chat", "chat"],
		],
	},
];

/**
 * The sidebar and its sm-breakpoint backdrop. Extracted from App.tsx so no
 * file crosses the 400-line rule; App owns the open/collapsed state and the
 * drawer focus trap.
 */
export function Sidebar({
	tab,
	open,
	onToggle,
	onPick,
	onClose,
	onKeyDown,
}: {
	tab: TabName;
	open: boolean;
	onToggle: () => void;
	onPick: (tab: TabName) => void;
	onClose: () => void;
	onKeyDown: (e: React.KeyboardEvent) => void;
}) {
	return (
		<>
			{open && (
				<div
					className="sidebar-backdrop"
					onClick={onClose}
					aria-hidden="true"
				/>
			)}
			<aside
				className={open ? "sidebar" : "sidebar collapsed"}
				onKeyDown={onKeyDown}
			>
				<div className="sidebar-titlebar">
					<span className="traffic" aria-hidden="true">
						<i />
						<i />
						<i />
					</span>
					<button
						type="button"
						className="icon-btn"
						aria-label="Toggle sidebar"
						aria-expanded={open}
						title="Toggle sidebar"
						onClick={onToggle}
					>
						<Icon name="sidebar" size={15} />
					</button>
				</div>
				<nav className="sidebar-nav" aria-label="tool navigation">
					{NAV_GROUPS.map((group) => (
						<div className="nav-group" key={group.title}>
							<span className="nav-title">{group.title}</span>
							{group.items.map(([key, name, icon]) => (
								<button
									type="button"
									key={key}
									className={tab === key ? "nav-btn is-active" : "nav-btn"}
									title={name}
									onClick={() => onPick(key)}
								>
									<Icon name={icon} size={15} />
									<span className="nav-label">{name}</span>
								</button>
							))}
						</div>
					))}
				</nav>
			</aside>
		</>
	);
}
