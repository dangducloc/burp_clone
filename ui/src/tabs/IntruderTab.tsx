import { useCallback, useEffect, useMemo, useState } from "react";
import type { PayloadSource } from "../lib/api";
import { api } from "../lib/api";
import { crlfHead } from "../lib/text";
import type {
	IntruderJob,
	IntruderJobState,
	IntruderMode,
	IntruderResult,
	Macro,
} from "../lib/types";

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
 * Payload count for one set — shown before firing so the attack size is
 * never a surprise. null = unknown (file payloads are read engine-side).
 */
function sourceCount(source: SourceState): number | null {
	if (source.type === "manual") {
		return source.values
			.split("\n")
			.map((v) => v.trim())
			.filter((v) => v !== "").length;
	}
	if (source.type === "range") {
		const from = Number(source.from);
		const to = Number(source.to);
		if (!Number.isInteger(from) || !Number.isInteger(to) || to < from) {
			return null;
		}
		return to - from + 1;
	}
	return null;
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

/** HTTP status class for the results table tint. */
function statusClass(status: number | null): string {
	if (status === null) return "";
	if (status < 300) return "is-ok";
	if (status < 400) return "is-redirect";
	if (status < 500) return "is-client-error";
	return "is-server-error";
}

const STATE_LABEL: Record<IntruderJobState, string> = {
	running: "running",
	paused: "paused",
	done: "done",
	cancelled: "cancelled",
	error: "error",
};

/**
 * Intruder (M9): mark payload positions in a request template with §, pick
 * the payload sets, and let the engine fire them through the shared sender.
 * Out-of-scope targets are refused by the engine (ADR-9).
 */
export function IntruderTab({ run, version }: Props) {
	const [template, setTemplate] = useState(DEFAULT_TEMPLATE);
	const [mode, setMode] = useState<IntruderMode>("sniper");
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

	const activeState = activeJob?.state ?? null;
	const canPause = activeState === "running";
	const canResume = activeState === "paused";
	const canCancel = activeState === "running" || activeState === "paused";
	const progressPct =
		activeJob !== null && activeJob.total > 0
			? Math.min(100, Math.round((activeJob.completed / activeJob.total) * 100))
			: 0;

	return (
		<div className="intr-root">
			<div className="intr-topbar">
				<fieldset className="intr-cluster">
					<legend className="sr-only">Attack mode</legend>
					<div className="intr-segmented">
						<button
							type="button"
							className={mode === "sniper" ? "is-active" : ""}
							aria-pressed={mode === "sniper"}
							onClick={() => setMode("sniper")}
						>
							Sniper
						</button>
						<button
							type="button"
							className={mode === "pitchfork" ? "is-active" : ""}
							aria-pressed={mode === "pitchfork"}
							onClick={() => setMode("pitchfork")}
						>
							Pitchfork
						</button>
						<button
							type="button"
							className={mode === "clusterbomb" ? "is-active" : ""}
							aria-pressed={mode === "clusterbomb"}
							onClick={() => setMode("clusterbomb")}
						>
							Cluster bomb
						</button>
					</div>
				</fieldset>

				<div className="intr-cluster">
					<label className="intr-field" htmlFor="intr-conc">
						concurrency
						<input
							id="intr-conc"
							type="number"
							min={1}
							max={64}
							value={concurrency}
							onChange={(e) => setConcurrency(e.target.value)}
						/>
					</label>
					<label className="intr-field" htmlFor="intr-delay">
						delay ms
						<input
							id="intr-delay"
							type="number"
							min={0}
							value={delayMs}
							onChange={(e) => setDelayMs(e.target.value)}
						/>
					</label>
					<label className="intr-field" htmlFor="intr-rate">
						req/s
						<input
							id="intr-rate"
							type="number"
							min={0}
							value={ratePerSec}
							onChange={(e) => setRatePerSec(e.target.value)}
						/>
					</label>
				</div>

				<label className="intr-field intr-grep" htmlFor="intr-grep">
					grep
					<input
						id="intr-grep"
						className="mono"
						placeholder="RE2 pattern (head + body)"
						value={matchPattern}
						onChange={(e) => setMatchPattern(e.target.value)}
					/>
				</label>

				<fieldset className="intr-actions">
					<legend className="sr-only">Attack controls</legend>
					<button
						type="button"
						className="primary intr-start"
						disabled={starting}
						onClick={start}
					>
						{starting ? "Starting…" : "Start attack"}
					</button>
					<button
						type="button"
						disabled={!canPause}
						title={canPause ? "Pause the running attack" : "No running attack"}
						onClick={() =>
							activeId !== null && run(api.pauseIntruderJob(activeId))
						}
					>
						Pause
					</button>
					<button
						type="button"
						disabled={!canResume}
						title={canResume ? "Resume the paused attack" : "No paused attack"}
						onClick={() =>
							activeId !== null && run(api.resumeIntruderJob(activeId))
						}
					>
						Resume
					</button>
					<button
						type="button"
						disabled={!canCancel}
						title={canCancel ? "Cancel the attack" : "Nothing to cancel"}
						onClick={() =>
							activeId !== null && run(api.cancelIntruderJob(activeId))
						}
					>
						Cancel
					</button>
				</fieldset>
			</div>

			{activeJob !== null && (
				<div
					className={`intr-progress is-${activeJob.state}`}
					aria-live="polite"
				>
					<span className={`intr-state-pill is-${activeJob.state}`}>
						{STATE_LABEL[activeJob.state]}
					</span>
					<div
						className="intr-progress-track"
						role="progressbar"
						aria-valuenow={activeJob.completed}
						aria-valuemin={0}
						aria-valuemax={activeJob.total}
						aria-label="Attack progress"
					>
						<div
							className="intr-progress-fill"
							style={{ width: `${progressPct}%` }}
						/>
					</div>
					<span className="intr-progress-counts mono">
						{activeJob.completed}/{activeJob.total}
					</span>
					<span
						className={`intr-matched-count ${activeJob.matched > 0 ? "has-matches" : ""}`}
					>
						{activeJob.matched} matched
					</span>
				</div>
			)}

			{jobs.length > 0 && (
				<div className="intr-jobs" role="tablist" aria-label="Recent attacks">
					{jobs.map((job) => (
						<button
							key={job.id}
							type="button"
							role="tab"
							aria-selected={job.id === activeId}
							className={
								job.id === activeId ? "intr-job is-active" : "intr-job"
							}
							onClick={() => setActiveId(job.id)}
						>
							<span
								className={`intr-job-dot is-${job.state}`}
								aria-hidden="true"
							/>
							<span className="intr-job-id">#{job.id}</span>
							<span className="intr-job-target mono">
								{job.method} {job.scheme}://{job.host}:{job.port}
								{job.target}
							</span>
							<span className="intr-job-count mono">
								{job.completed}/{job.total}
							</span>
						</button>
					))}
				</div>
			)}

			<div className="intr-panes">
				<section
					className="intr-pane intr-pane-request"
					aria-label="Request template"
				>
					<header className="intr-pane-head">
						<span className="intr-pane-title">Request template</span>
						<span
							className="intr-hint"
							title="§ (0xA7) marks a payload position — one per set"
						>
							§ marks a payload position
						</span>
					</header>
					<textarea
						className="intr-template mono"
						value={template}
						spellCheck={false}
						aria-label="Request template"
						onChange={(e) => setTemplate(e.target.value)}
					/>

					<div className="intr-processors">
						<label className="intr-field" htmlFor="intr-prefix">
							prefix
							<input
								id="intr-prefix"
								value={prefix}
								onChange={(e) => setPrefix(e.target.value)}
							/>
						</label>
						<label className="intr-field" htmlFor="intr-suffix">
							suffix
							<input
								id="intr-suffix"
								value={suffix}
								onChange={(e) => setSuffix(e.target.value)}
							/>
						</label>
						<label className="intr-field" htmlFor="intr-encode">
							encode
							<select
								id="intr-encode"
								value={encode}
								onChange={(e) =>
									setEncode(e.target.value as "none" | "url" | "base64" | "hex")
								}
							>
								<option value="none">none</option>
								<option value="url">url</option>
								<option value="base64">base64</option>
								<option value="hex">hex</option>
							</select>
						</label>
						<label className="intr-field" htmlFor="intr-hash">
							hash
							<select
								id="intr-hash"
								value={hash}
								onChange={(e) =>
									setHash(e.target.value as "none" | "md5" | "sha1" | "sha256")
								}
							>
								<option value="none">none</option>
								<option value="md5">md5</option>
								<option value="sha1">sha1</option>
								<option value="sha256">sha256</option>
							</select>
						</label>
					</div>

					<div className="intr-sets-head">
						<span className="intr-pane-title">Payload sets</span>
						<button
							type="button"
							className="intr-add-set"
							onClick={() => setSources((prev) => [...prev, newSource()])}
						>
							+ add set
						</button>
					</div>
					<div className="intr-sets">
						{sources.map((source, i) => {
							const count = sourceCount(source);
							return (
								<div key={source.id} className="intr-set">
									<select
										className="intr-set-type"
										aria-label={`Payload set ${i + 1} type`}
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
											className="intr-set-body mono"
											value={source.values}
											placeholder="one payload per line"
											aria-label={`Payload set ${i + 1} values`}
											onChange={(e) =>
												patchSource(i, { values: e.target.value })
											}
										/>
									)}
									{source.type === "range" && (
										<div className="intr-set-range">
											<input
												type="number"
												aria-label={`Payload set ${i + 1} from`}
												value={source.from}
												onChange={(e) =>
													patchSource(i, { from: e.target.value })
												}
											/>
											<span className="intr-set-range-sep" aria-hidden="true">
												…
											</span>
											<input
												type="number"
												aria-label={`Payload set ${i + 1} to`}
												value={source.to}
												onChange={(e) => patchSource(i, { to: e.target.value })}
											/>
										</div>
									)}
									{source.type === "file" && (
										<input
											className="intr-set-file mono"
											value={source.path}
											placeholder="users.txt (in data/payloads)"
											aria-label={`Payload set ${i + 1} file`}
											onChange={(e) => patchSource(i, { path: e.target.value })}
										/>
									)}
									<span
										className={`intr-set-count ${count === null || count === 0 ? "is-zero" : ""}`}
										title={
											count === null
												? "unknown (file read engine-side)"
												: "payloads in this set"
										}
									>
										{count === null
											? "file"
											: `${count} payload${count === 1 ? "" : "s"}`}
									</span>
									{sources.length > 1 && (
										<button
											type="button"
											className="intr-set-remove"
											aria-label={`Remove payload set ${i + 1}`}
											onClick={() =>
												setSources((prev) => prev.filter((_, x) => x !== i))
											}
										>
											×
										</button>
									)}
								</div>
							);
						})}
					</div>

					{macros.length > 0 && (
						<div className="intr-macros">
							<span className="intr-macros-label">Macros</span>
							{macros.map((macro) => (
								<label key={macro.id} className="intr-macro">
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
							<span className="intr-macros-hint">
								tokens are substituted before the attack
							</span>
						</div>
					)}
				</section>

				<section className="intr-pane intr-pane-results" aria-label="Results">
					<header className="intr-pane-head">
						<span className="intr-pane-title">
							Results
							<span className="intr-results-count mono">{results.length}</span>
						</span>
						<span className="rep-spacer" />
						<label className="intr-toggle">
							<input
								type="checkbox"
								checked={matchedOnly}
								onChange={(e) => setMatchedOnly(e.target.checked)}
							/>
							matched only
						</label>
						<select
							className="intr-sort"
							aria-label="Sort results by"
							value={sort}
							onChange={(e) => setSort(e.target.value as SortKey)}
						>
							{SORTABLE.map((s) => (
								<option key={s} value={s}>
									{s}
								</option>
							))}
						</select>
						<button
							type="button"
							className="intr-order"
							aria-label={`Sort ${order === "asc" ? "descending" : "ascending"}`}
							title={`Sort ${order === "asc" ? "descending" : "ascending"}`}
							onClick={() => setOrder(order === "asc" ? "desc" : "asc")}
						>
							{order === "asc" ? "↑" : "↓"}
						</button>
					</header>

					{activeJob === null ? (
						<div className="intr-empty">
							<div className="intr-empty-title">No attack selected</div>
							<div className="intr-empty-hint">
								Start an attack, or pick one from the recent-attacks strip
								above.
							</div>
						</div>
					) : results.length === 0 ? (
						<div className="intr-empty">
							<div className="intr-empty-title">No results yet</div>
							<div className="intr-empty-hint">
								{activeState === "running"
									? "The attack is running — results stream in as responses land."
									: "This attack has no recorded results."}
							</div>
						</div>
					) : (
						<div className="intr-table-wrap">
							<table className="intr-table">
								<thead>
									<tr>
										<th scope="col">#</th>
										<th scope="col">pos</th>
										<th scope="col" className="is-left">
											payload
										</th>
										<th scope="col">status</th>
										<th scope="col">len</th>
										<th scope="col">diff</th>
										<th scope="col" className="is-left">
											extracted
										</th>
									</tr>
								</thead>
								<tbody>
									{results.map((r) => (
										<tr
											key={r.id}
											className={r.matched === 1 ? "is-matched" : ""}
										>
											<td className="intr-num muted">{r.seq}</td>
											<td className="intr-num muted">{r.position}</td>
											<td className="intr-payload mono" title={r.payload}>
												{r.error ?? r.payload}
											</td>
											<td
												className={`intr-num intr-status ${r.error !== null ? "is-error" : statusClass(r.status)}`}
											>
												{r.error !== null ? "err" : (r.status ?? "—")}
											</td>
											<td className="intr-num">{r.res_len}</td>
											<td className="intr-num">
												{r.diff === null ? "—" : r.diff}
											</td>
											<td className="intr-extracted muted">
												{r.extracted ?? ""}
											</td>
										</tr>
									))}
								</tbody>
							</table>
						</div>
					)}
				</section>
			</div>
		</div>
	);
}
