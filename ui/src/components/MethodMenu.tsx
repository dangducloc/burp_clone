import { useEffect, useRef, useState } from "react";
import { HTTP_METHODS, switchRequestMethod } from "../lib/method";

/**
 * The Repeater method chip: clicking the method opens the 9-method menu and
 * picking one switches the request-line method, moves query params into a
 * form body for POST/PUT/PATCH, and auto-adjusts framing headers.
 * Read-only hop views keep the static chip.
 */
export function MethodMenu({
	method,
	editable,
	reqText,
	onChange,
}: {
	method: string;
	editable: boolean;
	reqText: string;
	onChange: (next: string) => void;
}) {
	const [open, setOpen] = useState(false);
	const wrapRef = useRef<HTMLSpanElement | null>(null);

	// a click anywhere outside the chip closes the menu
	useEffect(() => {
		if (!open) return;
		const onDown = (e: PointerEvent) => {
			if (
				wrapRef.current !== null &&
				!wrapRef.current.contains(e.target as Node)
			) {
				setOpen(false);
			}
		};
		document.addEventListener("pointerdown", onDown);
		return () => {
			document.removeEventListener("pointerdown", onDown);
		};
	}, [open]);

	if (!editable) {
		return <span className="rep-method">{method}</span>;
	}

	return (
		<span className="rep-method-wrap" ref={wrapRef}>
			<button
				type="button"
				className="rep-method rep-method-btn"
				aria-haspopup="menu"
				aria-expanded={open}
				aria-label={`HTTP method ${method} - click to switch`}
				title="method-mutator: switch method, move query params into the body, adjust body headers"
				onClick={() => setOpen((v) => !v)}
				onKeyDown={(e) => {
					if (e.key === "Escape") setOpen(false);
				}}
			>
				{method}
				<span className="rep-method-caret" aria-hidden="true">
					▾
				</span>
			</button>
			{open && (
				<div
					className="menu rep-method-menu"
					role="menu"
					aria-label="switch request method"
				>
					{HTTP_METHODS.map((m) => (
						<button
							key={m}
							type="button"
							role="menuitem"
							className={m === method ? "is-checked" : undefined}
							onClick={() => {
								setOpen(false);
								if (m !== method) onChange(switchRequestMethod(reqText, m));
							}}
							onKeyDown={(e) => {
								if (e.key === "Escape") setOpen(false);
							}}
						>
							{m}
							{m === method && (
								<span className="rep-method-check" aria-hidden="true">
									✓
								</span>
							)}
						</button>
					))}
				</div>
			)}
		</span>
	);
}
