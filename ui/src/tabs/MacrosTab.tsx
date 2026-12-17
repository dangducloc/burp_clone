import { useCallback, useEffect, useState } from "react";
import { api } from "../lib/api";
import { crlfHead } from "../lib/text";
import type { Macro } from "../lib/types";

interface Props {
	/** Surfaces async failures to the app-wide error banner. */
	run: (p: Promise<unknown>) => void;
}

interface ExtractionDraft {
	id: number;
	name: string;
	pattern: string;
}

let nextRuleId = 1;

function newRule(): ExtractionDraft {
	return { id: nextRuleId++, name: "", pattern: "" };
}

const PANEL: React.CSSProperties = {
	display: "flex",
	flexDirection: "column",
	gap: 6,
	padding: 8,
};

/**
 * Macros (M10): a stored request plus extraction rules. Running a macro
 * sends its request through the shared sender (the engine scope-checks it)
 * and captures the tokens; the tokens are substituted into other requests
 * through `{{name}}` placeholders.
 */
export function MacrosTab({ run }: Props) {
	const [macros, setMacros] = useState<Macro[]>([]);
	const [selectedId, setSelectedId] = useState<number | null>(null);
	const [name, setName] = useState("");
	const [reqText, setReqText] = useState("GET / HTTP/1.1\r\nHost: ");
	const [extractions, setExtractions] = useState<ExtractionDraft[]>([]);
	const [notes, setNotes] = useState("");
	const [tokens, setTokens] = useState<Record<string, string> | null>(null);
	const [result, setResult] = useState<string | null>(null);

	const refresh = useCallback(async () => {
		const { macros: list } = await api.listMacros();
		setMacros(list);
	}, []);

	useEffect(() => {
		run(refresh());
	}, [refresh, run]);

	/** Loads a macro into the editor. */
	const load = useCallback((macro: Macro) => {
		setSelectedId(macro.id);
		setName(macro.name);
		setReqText(atob(macro.request_b64));
		setExtractions(
			macro.extractions.map((e) => ({
				id: nextRuleId++,
				name: e.name,
				pattern: e.pattern,
			})),
		);
		setNotes(macro.notes);
		setTokens(Object.keys(macro.tokens).length > 0 ? macro.tokens : null);
		setResult(
			macro.last_error !== null
				? `last run failed: ${macro.last_error}`
				: macro.last_status !== null
					? `last run: ${macro.last_status}`
					: null,
		);
	}, []);

	const save = useCallback(() => {
		const payload = {
			name,
			raw_b64: btoa(crlfHead(reqText)),
			extractions: extractions.filter((e) => e.name !== ""),
			notes,
		};
		run(
			(async () => {
				if (selectedId === null) {
					const { macro } = await api.createMacro(payload);
					await refresh();
					load(macro);
				} else {
					const { macro } = await api.updateMacro(selectedId, payload);
					await refresh();
					load(macro);
				}
				setResult("saved");
			})(),
		);
	}, [name, reqText, extractions, notes, selectedId, run, refresh, load]);

	const runMacro = useCallback(() => {
		if (selectedId === null) return;
		run(
			(async () => {
				const res = await api.runMacro(selectedId);
				setTokens(res.tokens);
				setResult(
					res.missing.length > 0
						? `run ok (${res.status}) — missing: ${res.missing.join(", ")}`
						: `run ok (${res.status}) — flow #${res.flow_id}`,
				);
				await refresh();
			})(),
		);
	}, [selectedId, run, refresh]);

	return (
		<div style={{ display: "flex", flex: 1, minHeight: 0 }}>
			<div
				style={{
					width: "30%",
					overflowY: "auto",
					borderRight: "1px solid var(--line)",
					padding: 8,
				}}
			>
				<button
					type="button"
					onClick={() => {
						setSelectedId(null);
						setName("");
						setReqText("GET / HTTP/1.1\r\nHost: ");
						setExtractions([]);
						setNotes("");
						setTokens(null);
						setResult(null);
					}}
				>
					+ new
				</button>
				{macros.map((macro) => (
					<div
						key={macro.id}
						style={{ display: "flex", gap: 6, alignItems: "center" }}
					>
						<button
							type="button"
							style={{
								flex: 1,
								textAlign: "left",
								fontWeight: macro.id === selectedId ? "bold" : undefined,
							}}
							onClick={() => load(macro)}
						>
							{macro.name}
							<span className="muted"> #{macro.id}</span>
						</button>
						<button
							type="button"
							title="delete"
							onClick={() =>
								run(
									(async () => {
										await api.deleteMacro(macro.id);
										if (macro.id === selectedId) setSelectedId(null);
										await refresh();
									})(),
								)
							}
						>
							×
						</button>
					</div>
				))}
				{macros.length === 0 && <p className="muted">no macros yet</p>}
			</div>

			<div style={{ ...PANEL, flex: 1, minWidth: 0 }}>
				<div style={{ display: "flex", gap: 6, alignItems: "center" }}>
					<input
						placeholder="macro name"
						value={name}
						onChange={(e) => setName(e.target.value)}
						style={{ flex: 1 }}
					/>
					<button type="button" onClick={save}>
						Save
					</button>
					<button
						type="button"
						disabled={selectedId === null}
						onClick={runMacro}
					>
						Run
					</button>
				</div>

				<span className="muted">request (raw bytes)</span>
				<textarea
					value={reqText}
					spellCheck={false}
					onChange={(e) => setReqText(e.target.value)}
					style={{
						flex: 1,
						minHeight: 120,
						resize: "none",
						padding: 8,
						fontFamily: "var(--mono)",
						fontSize: 12,
						whiteSpace: "pre",
						overflow: "auto",
					}}
				/>

				<span className="muted">
					extraction rules — capture group 1 becomes the token
				</span>
				{extractions.map((rule) => (
					<div
						key={rule.id}
						style={{ display: "flex", gap: 6, alignItems: "center" }}
					>
						<input
							placeholder="token name (csrf)"
							value={rule.name}
							onChange={(e) =>
								setExtractions(
									extractions.map((r) =>
										r.id === rule.id ? { ...r, name: e.target.value } : r,
									),
								)
							}
							style={{ width: 160 }}
						/>
						<input
							placeholder='RE2, e.g. value="([^"]+)"'
							value={rule.pattern}
							onChange={(e) =>
								setExtractions(
									extractions.map((r) =>
										r.id === rule.id ? { ...r, pattern: e.target.value } : r,
									),
								)
							}
							style={{ flex: 1 }}
						/>
						<button
							type="button"
							onClick={() =>
								setExtractions(extractions.filter((r) => r.id !== rule.id))
							}
						>
							×
						</button>
					</div>
				))}
				<div>
					<button
						type="button"
						onClick={() => setExtractions([...extractions, newRule()])}
					>
						+ rule
					</button>
					<span className="muted" style={{ marginLeft: 8 }}>
						use the token as {"{{name}}"} in another request
					</span>
				</div>

				<input
					placeholder="notes"
					value={notes}
					onChange={(e) => setNotes(e.target.value)}
				/>

				{result !== null && <p className="muted">{result}</p>}
				{tokens !== null && (
					<pre
						style={{
							margin: 0,
							padding: 8,
							background: "var(--bg-input)",
							border: "1px solid var(--line)",
							overflow: "auto",
							maxHeight: 160,
							whiteSpace: "pre-wrap",
							wordBreak: "break-all",
						}}
					>
						{Object.entries(tokens)
							.map(([key, value]) => `${key} = ${value}`)
							.join("\n") || "(no tokens captured)"}
					</pre>
				)}
				<p className="muted">
					A macro run is scope-checked by the engine like any other tool send
					(ADR-9); the captured tokens are substituted before the target request
					reaches the sender.
				</p>
			</div>
		</div>
	);
}
