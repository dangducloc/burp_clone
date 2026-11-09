import { useEffect, useState } from "react";
import { api } from "../lib/api";

/**
 * The Export menu (Burp-style "Copy as fetch/curl"): exports a flow's
 * request bytes as a replayable script — curl for shells, Python for
 * anything with duplicated headers or binary bodies. The generated code
 * opens in a dialog with copy + download; the engine builds it
 * byte-exactly from the raw request (body travels base64, duplicate
 * headers stay duplicates, hop-by-hop headers are dropped).
 */
export function ExportMenu({
	flowId,
	run,
	onDone,
}: {
	flowId: number;
	run: (p: Promise<unknown>) => void;
	/** Called with the generated code once it is ready. */
	onDone: (code: string, format: "curl" | "python") => void;
}) {
	const [open, setOpen] = useState(false);
	return (
		<span style={{ position: "relative", display: "inline-flex" }}>
			<button
				type="button"
				aria-expanded={open}
				aria-haspopup="menu"
				onClick={() => setOpen((v) => !v)}
				onKeyDown={(e) => {
					if (e.key === "Escape") setOpen(false);
				}}
			>
				Export
				<span className="chev" aria-hidden="true">
					▾
				</span>
			</button>
			{open && (
				<div className="menu">
					<button
						type="button"
						onClick={() => {
							setOpen(false);
							run(
								api
									.exportRequest(flowId, "curl")
									.then((r) => onDone(r.code, "curl")),
							);
						}}
					>
						Copy as curl
					</button>
					<button
						type="button"
						onClick={() => {
							setOpen(false);
							run(
								api
									.exportRequest(flowId, "python")
									.then((r) => onDone(r.code, "python")),
							);
						}}
					>
						Copy as Python
					</button>
				</div>
			)}
		</span>
	);
}

/**
 * The export dialog: shows the generated script, copies it to the
 * clipboard on demand (clipboard needs a user gesture on some browsers,
 * so the dialog's own button is the reliable path), and offers a file
 * download named after the flow.
 */
export function ExportDialog({
	code,
	format,
	flowLabel,
	onClose,
}: {
	code: string;
	format: "curl" | "python";
	flowLabel: string;
	onClose: () => void;
}) {
	const [copied, setCopied] = useState(false);
	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") onClose();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [onClose]);

	const filename = `flow-${flowLabel}.${format === "python" ? "py" : "sh"}`;
	const download = () => {
		const url = URL.createObjectURL(new Blob([code], { type: "text/plain" }));
		const a = document.createElement("a");
		a.href = url;
		a.download = filename;
		a.click();
		URL.revokeObjectURL(url);
	};

	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: clicking the backdrop dismisses the dialog
		<div
			className="modal-overlay"
			role="presentation"
			onClick={(e) => {
				if (e.target === e.currentTarget) onClose();
			}}
		>
			<div className="modal" role="dialog" aria-label="exported request">
				<div className="modal-head">
					<strong>
						{format === "python" ? "Python (http.client)" : "curl"} —{" "}
						{flowLabel}
					</strong>
					<span className="detail-actions">
						<button
							type="button"
							onClick={() => {
								navigator.clipboard
									.writeText(code)
									.then(() => setCopied(true))
									.catch(() => setCopied(false));
							}}
						>
							{copied ? "copied ✓" : "copy"}
						</button>
						<button type="button" onClick={download}>
							download
						</button>
						<button type="button" onClick={onClose}>
							close
						</button>
					</span>
				</div>
				<pre className="modal-code">{code}</pre>
			</div>
		</div>
	);
}
