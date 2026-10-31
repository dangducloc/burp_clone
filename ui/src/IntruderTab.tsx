import { useCallback, useEffect, useMemo, useState } from "react";
import type { PayloadSource } from "./api";
import { api } from "./api";
import type { IntruderJob, IntruderResult, Macro } from "./types";

interface Props {
	/** Surfaces async failures to the app-wide error banner. */
	run: (p: Promise<unknown>) => void;
	/** Live-updates when the engine reports Intruder progress. */
	version: number;
}

type SourceType = "manual" | "range" | "file";

interface SourceState {
	id: number;
	type: SourceType;
	values: string;
	from: string;
	to: string;
	path: string;
}

let nextSourceId = 1;

function newSource(): SourceState {
	return {
		id: nextSourceId++,
		type: "manual",
		values: "",
		from: "1",
		to: "10",
		path: "",
	};
}

const DEFAULT_TEMPLATE =
	"GET /?q=§payload§ HTTP/1.1\r\nHost: 127.0.0.1:3000\r\n\r\n";

/**
 * The DOM textarea API strips \r (HTML spec), so anything typed or pasted
 * ends up LF-only — most servers reject that. Normalize the head back to
 * CRLF on send; the body is left untouched (binary-safe).
 * @param {string} text
 * @returns {string}
 */
function crlfHead(text: string): string {
	const m = /\r?\n\r?\n/.exec(text);
	const headEnd = m === null ? text.length : (m.index ?? 0) + m[0].length;
	return text.slice(0, headEnd).replace(/\r?\n/g, "\r\n") + text.slice(headEnd);
}

/**
 * @param {SourceState} source
 * @returns {PayloadSource | null} null when the source is incomplete
 */
function toPayloadSource(source: SourceState): PayloadSource | null {
	if (source.type === "manual") {
		const values = source.values
			.split("\n")
			.map((v) => v.trim())
			.filter((v) => v !== "");
		if (values.length === 0) return null;
		return { type: "manual", values };
	}
	if (source.type === "range") {
		const from = Number(source.from);
		const to = Number(source.to);
		if (!Number.isInteger(from) || !Number.isInteger(to)) return null;
		return { type: "range", from, to };
	}
	if (source.path.trim() === "") return null;
	return { type: "file", path: source.path.trim() };
}

const SORTABLE = [
	"seq",
	"position",
	"payload",
	"status",
	"res_len",
	"diff",
	"matched",
] as const;

type SortKey = (typeof SORTABLE)[number];

/**
 * Intruder (M9): mark payload positions in a request template with §, pick
 * the payload sets, and let the engine fire them through the shared sender.
 * Out-of-scope targets are refused by the engine (ADR-9).
 */
export function IntruderTab({ run, version }: Props) {
	const [template, setTemplate] = useState(DEFAULT_TEMPLATE);
	const [mode, setMode] = useState<"sniper" | "pitchfork">("sniper");
	const [sources, setSources] = useState<SourceState[]>([newSource()]);
	const [prefix, setPrefix] = useState("");
	const [suffix, setSuffix] = useState("");
	const [encode, setEncode] = useState<"none" | "url" | "base64" | "hex">(
		"none",
	);
	const [hash, setHash] = useState<"none" | "md5" | "sha1" | "sha256">("none");
	const [concurrency, setConcurrency] = useState("1");
	const [delayMs, setDelayMs] = useState("0");
	const [ratePerSec, setRatePerSec] = useState("0");
	const [matchPattern, setMatchPattern] = useState("");
	const [jobs, setJobs] = useState<IntruderJob[]>([]);
	const [activeId, setActiveId] = useState<number | null>(null);
	const [results, setResults] = useState<IntruderResult[]>([]);
	const [sort, setSort] = useState<SortKey>("seq");
	const [order, setOrder] = useState<"asc" | "desc">("asc");
	const [matchedOnly, setMatchedOnly] = useState(false);
	const [starting, setStarting] = useState(false);
	const [macros, setMacros] = useState<Macro[]>([]);
	const [macroIds, setMacroIds] = useState<number[]>([]);

	const refreshJobs = useCallback(async () => {
		const { jobs: list } = await api.listIntruderJobs();
		setJobs(list);
	}, []);

	const refreshMacros = useCallback(async () => {
		setMacros((await api.listMacros()).macros);
	}, []);

	useEffect(() => {
		run(refreshMacros());
	}, [refreshMacros, run]);

	useEffect(() => {
		// `version` bumps whenever the engine reports Intruder progress
		void version;
		run(refreshJobs());
	}, [refreshJobs, run, version]);

	const refreshResults = useCallback(async () => {
		if (activeId === null) {
			setResults([]);
			return;
		}
		const { results: list } = await api.listIntruderResults(activeId, {
			limit: 500,
			sort,
			order,
			...(matchedOnly ? { matched_only: "1" } : {}),
		});
		setResults(list);
	}, [activeId, sort, order, matchedOnly]);

	useEffect(() => {
		// `version` bumps whenever the engine reports Intruder progress
		void version;
		run(refreshResults());
	}, [refreshResults, run, version]);

	const patchSource = useCallback(
		(index: number, changes: Partial<SourceState>) => {
			setSources((prev) =>
				prev.map((s, i) => (i === index ? { ...s, ...changes } : s)),
			);
		},
		[],
	);

	const start = useCallback(() => {
		const payloadSets = sources
			.map(toPayloadSource)
			.filter((s): s is PayloadSource => s !== null);
		if (payloadSets.length === 0) {
			run(Promise.reject(new Error("add at least one payload")));
			return;
		}
		setStarting(true);
		run(
			(async () => {
				try {
					const { job } = await api.startIntruderJob({
						raw_b64: btoa(crlfHead(template)),
						mode,
						payload_sets: payloadSets,
						processors: { prefix, suffix, encode, hash },
						config: {
							concurrency: Number(concurrency) || 1,
							delay_ms: Number(delayMs) || 0,
							rate_per_sec: Number(ratePerSec) || 0,
						},
						...(matchPattern === "" ? {} : { match_pattern: matchPattern }),
						...(macroIds.length > 0 ? { macro_ids: macroIds } : {}),
					});
					setActiveId(job.id);
					await refreshJobs();
				} finally {
					setStarting(false);
				}
			})(),
		);
	}, [
		sources,
		template,
		mode,
		prefix,
		suffix,
		encode,
		hash,
		concurrency,
		delayMs,
		ratePerSec,
		matchPattern,
		macroIds,
		refreshJobs,
		run,
	]);

	const activeJob = useMemo(
		() => jobs.find((j) => j.id === activeId) ?? null,
		[jobs, activeId],
	);

	return (
		<div
			style={{
				display: "flex",
				flexDirection: "column",
				flex: 1,
				minHeight: 0,
				gap: 6,
				padding: 8,
			}}
		>
			<div
				style={{
					display: "flex",
					gap: 6,
					alignItems: "center",
					flexWrap: "wrap",
				}}
			>
				<select
					value={mode}
					onChange={(e) => setMode(e.target.value as "sniper" | "pitchfork")}
				>
					<option value="sniper">sniper</option>
					<option value="pitchfork">pitchfork</option>
				</select>
				<label className="muted">
					concurrency
					<input
						type="number"
						min={1}
						max={64}
						value={concurrency}
						onChange={(e) => setConcurrency(e.target.value)}
						style={{ width: 64, marginLeft: 4 }}
					/>
				</label>
				<label className="muted">
					delay ms
					<input
						type="number"
						min={0}
						value={delayMs}
						onChange={(e) => setDelayMs(e.target.value)}
						style={{ width: 70, marginLeft: 4 }}
					/>
				</label>
				<label className="muted">
					req/s
					<input
						type="number"
						min={0}
						value={ratePerSec}
						onChange={(e) => setRatePerSec(e.target.value)}
						style={{ width: 64, marginLeft: 4 }}
					/>
				</label>
				<label className="muted">
					grep
					<input
						placeholder="RE2 pattern (head + body)"
						value={matchPattern}
						onChange={(e) => setMatchPattern(e.target.value)}
						style={{ width: 160, marginLeft: 4 }}
					/>
				</label>
				<button type="button" disabled={starting} onClick={start}>
					{starting ? "Starting…" : "Start attack"}
				</button>
				<button
					type="button"
					disabled={activeId === null}
					onClick={() =>
						activeId !== null && run(api.pauseIntruderJob(activeId))
					}
				>
					Pause
				</button>
				<button
					type="button"
					disabled={activeId === null}
					onClick={() =>
						activeId !== null && run(api.resumeIntruderJob(activeId))
					}
				>
					Resume
				</button>
				<button
					type="button"
					disabled={activeId === null}
					onClick={() =>
						activeId !== null && run(api.cancelIntruderJob(activeId))
					}
				>
					Cancel
				</button>
				{activeJob !== null && (
					<span className="muted">
						job #{activeJob.id} · {activeJob.state} · {activeJob.completed}/
						{activeJob.total} · {activeJob.matched} matched
					</span>
				)}
			</div>

			{macros.length > 0 && (
				<div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
					<span className="muted">macros:</span>
					{macros.map((macro) => (
						<label key={macro.id} className="muted">
							<input
								type="checkbox"
								checked={macroIds.includes(macro.id)}
								onChange={(e) =>
									setMacroIds(
										e.currentTarget.checked
											? [...macroIds, macro.id]
											: macroIds.filter((id) => id !== macro.id),
									)
								}
							/>
							{macro.name}
						</label>
					))}
					<span className="muted">
						the tokens are substituted into the template before the attack
					</span>
				</div>
			)}

			<div style={{ display: "flex", flex: 1, minHeight: 0, gap: 8 }}>
				<div
					style={{
						display: "flex",
						flexDirection: "column",
						width: "48%",
						minHeight: 0,
						gap: 6,
					}}
				>
					<div className="muted">
						Template — wrap a payload position in § (§ marks 0xA7)
					</div>
					<textarea
						value={template}
						spellCheck={false}
						onChange={(e) => setTemplate(e.target.value)}
						style={{
							flex: 1,
							minHeight: 120,
							resize: "none",
							padding: 8,
							fontFamily: "monospace",
							fontSize: 12,
							whiteSpace: "pre",
							overflow: "auto",
						}}
					/>
					<div style={{ display: "flex", gap: 6, alignItems: "center" }}>
						<span className="muted">prefix</span>
						<input
							value={prefix}
							onChange={(e) => setPrefix(e.target.value)}
							style={{ width: 90 }}
						/>
						<span className="muted">suffix</span>
						<input
							value={suffix}
							onChange={(e) => setSuffix(e.target.value)}
							style={{ width: 90 }}
						/>
						<select
							value={encode}
							onChange={(e) =>
								setEncode(e.target.value as "none" | "url" | "base64" | "hex")
							}
						>
							<option value="none">no encode</option>
							<option value="url">url encode</option>
							<option value="base64">base64</option>
							<option value="hex">hex</option>
						</select>
						<select
							value={hash}
							onChange={(e) =>
								setHash(e.target.value as "none" | "md5" | "sha1" | "sha256")
							}
						>
							<option value="none">no hash</option>
							<option value="md5">md5</option>
							<option value="sha1">sha1</option>
							<option value="sha256">sha256</option>
						</select>
					</div>

					<div style={{ display: "flex", gap: 6, alignItems: "center" }}>
						<strong>Payload sets</strong>
						<button
							type="button"
							onClick={() => setSources((prev) => [...prev, newSource()])}
						>
							+ set
						</button>
					</div>
					{sources.map((source, i) => (
						<div
							key={source.id}
							style={{ display: "flex", gap: 6, alignItems: "flex-start" }}
						>
							<select
								value={source.type}
								onChange={(e) =>
									patchSource(i, {
										type: e.target.value as SourceType,
									})
								}
							>
								<option value="manual">manual</option>
								<option value="range">range</option>
								<option value="file">file</option>
							</select>
							{source.type === "manual" && (
								<textarea
									value={source.values}
									placeholder="one payload per line"
									onChange={(e) => patchSource(i, { values: e.target.value })}
									style={{
										flex: 1,
										minHeight: 44,
										fontFamily: "monospace",
										fontSize: 12,
									}}
								/>
							)}
							{source.type === "range" && (
								<span className="muted">
									<input
										type="number"
										value={source.from}
										onChange={(e) => patchSource(i, { from: e.target.value })}
										style={{ width: 70 }}
									/>
									…
									<input
										type="number"
										value={source.to}
										onChange={(e) => patchSource(i, { to: e.target.value })}
										style={{ width: 70 }}
									/>
								</span>
							)}
							{source.type === "file" && (
								<input
									value={source.path}
									placeholder="users.txt (in data/payloads)"
									onChange={(e) => patchSource(i, { path: e.target.value })}
									style={{ flex: 1 }}
								/>
							)}
							{sources.length > 1 && (
								<button
									type="button"
									title="remove payload set"
									onClick={() =>
										setSources((prev) => prev.filter((_, x) => x !== i))
									}
								>
									×
								</button>
							)}
						</div>
					))}
				</div>

				<div
					style={{
						display: "flex",
						flexDirection: "column",
						flex: 1,
						minHeight: 0,
						borderLeft: "1px solid #2c313a",
						paddingLeft: 8,
					}}
				>
					<div style={{ display: "flex", gap: 6, alignItems: "center" }}>
						<span className="muted">results ({results.length})</span>
						<label className="muted">
							<input
								type="checkbox"
								checked={matchedOnly}
								onChange={(e) => setMatchedOnly(e.target.checked)}
							/>
							matched only
						</label>
						<select
							value={sort}
							onChange={(e) => setSort(e.target.value as SortKey)}
						>
							{SORTABLE.map((s) => (
								<option key={s} value={s}>
									sort: {s}
								</option>
							))}
						</select>
						<button
							type="button"
							onClick={() => setOrder(order === "asc" ? "desc" : "asc")}
						>
							{order}
						</button>
					</div>
					<div style={{ overflow: "auto", flex: 1 }}>
						<table style={{ width: "100%", borderCollapse: "collapse" }}>
							<thead>
								<tr className="muted">
									<th style={{ textAlign: "left" }}>#</th>
									<th style={{ textAlign: "left" }}>pos</th>
									<th style={{ textAlign: "left" }}>payload</th>
									<th style={{ textAlign: "left" }}>status</th>
									<th style={{ textAlign: "right" }}>len</th>
									<th style={{ textAlign: "right" }}>diff</th>
									<th style={{ textAlign: "left" }}>extracted</th>
								</tr>
							</thead>
							<tbody>
								{results.map((r) => (
									<tr
										key={r.id}
										style={{
											background: r.matched === 1 ? "#1d2b1f" : undefined,
										}}
									>
										<td className="muted">{r.seq}</td>
										<td className="muted">{r.position}</td>
										<td
											style={{
												fontFamily: "monospace",
												fontSize: 12,
												maxWidth: 220,
												overflow: "hidden",
												textOverflow: "ellipsis",
												whiteSpace: "nowrap",
											}}
										>
											{r.error ?? r.payload}
										</td>
										<td>{r.status ?? "—"}</td>
										<td style={{ textAlign: "right" }}>{r.res_len}</td>
										<td style={{ textAlign: "right" }}>
											{r.diff === null ? "—" : r.diff}
										</td>
										<td className="muted">{r.extracted ?? ""}</td>
									</tr>
								))}
							</tbody>
						</table>
					</div>
				</div>
			</div>
		</div>
	);
}
