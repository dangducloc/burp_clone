import { useState } from "react";
import { api } from "../lib/api";

interface Props {
	/** Surfaces async failures to the app-wide error banner. */
	run: (p: Promise<unknown>) => void;
}

type Op = "base64" | "hex" | "url" | "html" | "gzip" | "jwt";
type Direction = "encode" | "decode";

const OPS: { op: Op; label: string; directions: Direction[] }[] = [
	{ op: "base64", label: "Base64", directions: ["encode", "decode"] },
	{ op: "hex", label: "Hex", directions: ["encode", "decode"] },
	{ op: "url", label: "URL", directions: ["encode", "decode"] },
	{ op: "html", label: "HTML", directions: ["encode", "decode"] },
	{ op: "gzip", label: "Gzip", directions: ["encode", "decode"] },
	{ op: "jwt", label: "JWT", directions: ["decode"] },
];

/** Decoder (M6): base64/hex/url/html/gzip transforms plus JWT decoding,
 * all via the engine's /v1/decode so the future agent reuses the exact
 * same ops. Bytes round-trip as latin1 (byte-exact). */
export function DecoderTab({ run }: Props) {
	const [input, setInput] = useState("");
	const [output, setOutput] = useState("");
	const [op, setOp] = useState<Op>("base64");
	const [direction, setDirection] = useState<Direction>("decode");

	const def = OPS.find((o) => o.op === op);
	if (def !== undefined && !def.directions.includes(direction)) {
		setDirection(def.directions[0]);
	}

	const apply = () => {
		if (input === "") return;
		run(
			(async () => {
				const result = await api.decode(op, direction, btoa(input));
				setOutput(atob(result.output_b64));
			})(),
		);
	};

	return (
		<div
			style={{
				display: "flex",
				flexDirection: "column",
				flex: 1,
				minHeight: 0,
				padding: 8,
				gap: 8,
			}}
		>
			<div style={{ display: "flex", gap: 6, alignItems: "center" }}>
				<select value={op} onChange={(e) => setOp(e.target.value as Op)}>
					{OPS.map((o) => (
						<option key={o.op} value={o.op}>
							{o.label}
						</option>
					))}
				</select>
				<select
					value={direction}
					onChange={(e) => setDirection(e.target.value as Direction)}
				>
					{(def?.directions ?? ["encode", "decode"]).map((d) => (
						<option key={d} value={d}>
							{d}
						</option>
					))}
				</select>
				<button type="button" onClick={apply}>
					Apply
				</button>
				<button
					type="button"
					onClick={() => {
						setInput(output);
						setOutput("");
					}}
				>
					Output → Input
				</button>
				<span className="muted">
					bytes are processed as raw bytes (latin1 view in this editor)
				</span>
			</div>
			<textarea
				value={input}
				spellCheck={false}
				placeholder="paste text here…"
				onChange={(e) => setInput(e.target.value)}
				style={{
					flex: 1,
					minHeight: 0,
					resize: "none",
					padding: 8,
					fontFamily: "monospace",
					fontSize: 12,
				}}
			/>
			<textarea
				value={output}
				spellCheck={false}
				placeholder="output…"
				readOnly
				style={{
					flex: 1,
					minHeight: 0,
					resize: "none",
					padding: 8,
					fontFamily: "monospace",
					fontSize: 12,
				}}
			/>
		</div>
	);
}
