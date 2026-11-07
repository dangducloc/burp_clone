import { useState } from "react";

/**
 * A small button + menu used to keep the nav bar short: tool and project
 * tabs collapse under one entry each. With `value` set it becomes a
 * filter picker: the button shows the chosen item and the selected item
 * gets a checkmark (same menu style everywhere). Closes on pick or Escape.
 */
export function Dropdown({
	label,
	items,
	onPick,
	active,
	value,
	isFiltering,
}: {
	label: string;
	items: [string, string][];
	onPick: (key: string) => void;
	active?: boolean;
	value?: string;
	isFiltering?: boolean;
}) {
	const [open, setOpen] = useState(false);
	const shown =
		value !== undefined
			? (items.find(([k]) => k === value)?.[1] ?? label)
			: label;
	return (
		<span style={{ position: "relative", display: "inline-flex" }}>
			<button
				type="button"
				className={`tb-btn${active ? " is-active" : ""}${
					isFiltering ? " is-filtering" : ""
				}`}
				aria-expanded={open}
				aria-haspopup="menu"
				onClick={() => setOpen((v) => !v)}
				onKeyDown={(e) => {
					if (e.key === "Escape") setOpen(false);
				}}
			>
				{shown}
				<span className="chev" aria-hidden="true">
					▾
				</span>
			</button>
			{open && (
				<div className="menu">
					{items.map(([key, name]) => (
						<button
							type="button"
							key={key || "all"}
							className={key === value ? "is-checked" : undefined}
							onClick={() => {
								onPick(key);
								setOpen(false);
							}}
							onKeyDown={(e) => {
								if (e.key === "Escape") setOpen(false);
							}}
						>
							{value !== undefined && key === value ? "✓ " : ""}
							{name}
						</button>
					))}
				</div>
			)}
		</span>
	);
}
