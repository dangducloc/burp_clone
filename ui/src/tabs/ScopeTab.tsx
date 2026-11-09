import { useCallback, useEffect, useState } from "react";
import { api } from "../lib/api";
import { Icon } from "../lib/icons";
import type { ScopeRule } from "../lib/types";

/**
 * The Scope view: include/exclude host-regex rules. Deleting a rule prunes
 * the flows that were only in scope through it, so `onFlowsChanged` lets
 * History drop them without waiting for a WS event.
 */
export function ScopeTab({
	run,
	onFlowsChanged,
}: {
	run: (p: Promise<unknown>) => void;
	onFlowsChanged: () => void;
}) {
	const [rules, setRules] = useState<ScopeRule[]>([]);
	const [kind, setKind] = useState<"include" | "exclude">("include");
	const [regex, setRegex] = useState("");
	const [error, setError] = useState<string | null>(null);

	const refresh = useCallback(async () => {
		setRules((await api.listScope()).rules);
	}, []);

	useEffect(() => {
		run(refresh());
	}, [refresh, run]);

	const addRule = () => {
		const draft = regex.trim();
		if (draft === "") {
			setError("Enter a host regex first.");
			return;
		}
		try {
			// the engine compiles the pattern on every request — fail fast here
			new RegExp(draft);
		} catch (e) {
			setError(`Invalid regex: ${e instanceof Error ? e.message : String(e)}`);
			return;
		}
		setError(null);
		setRegex("");
		run(
			(async () => {
				await api.addScope({ kind, host_regex: draft });
				await refresh();
			})(),
		);
	};

	return (
		<div className="scope-view">
			<div className="form-row">
				<span className="select-wrap">
					<select
						value={kind}
						onChange={(e) => setKind(e.target.value as "include" | "exclude")}
						aria-label="rule kind"
					>
						<option value="include">include</option>
						<option value="exclude">exclude</option>
					</select>
					<span className="select-chev" aria-hidden="true">
						<Icon name="chevronsUpDown" size={13} />
					</span>
				</span>
				<input
					className="mono"
					style={{ flex: "1 1 260px", minWidth: 0 }}
					placeholder="Host regex, e.g. .*\.lab\.local"
					value={regex}
					aria-label="host regex"
					onChange={(e) => {
						setRegex(e.target.value);
						if (error !== null) setError(null);
					}}
					onKeyDown={(e) => {
						if (e.key === "Enter") addRule();
					}}
				/>
				<button type="button" className="primary" onClick={addRule}>
					Add rule
				</button>
			</div>

			{error !== null && (
				<span className="inline-error" role="alert">
					<Icon name="alert" size={13} />
					{error}
				</span>
			)}

			<div className="info-note">
				<Icon name="info" size={14} />
				<span>
					Empty scope = every manually browsed request is forwarded but flagged
					out-of-scope; Repeater/agent traffic is hard-blocked (ADR-9).
				</span>
			</div>

			<div className="section-head">
				Rules
				<span className="count">{rules.length}</span>
			</div>
			<div className="card">
				{rules.length === 0 ? (
					<div className="card-empty">No rules yet. Scope is empty.</div>
				) : (
					rules.map((rule) => (
						<div className="card-row" key={rule.id}>
							<span className={`pill ${rule.kind}`}>{rule.kind}</span>
							{rule.enabled === 0 && (
								<span className="badge out" title="disabled">
									off
								</span>
							)}
							<span className="pattern" title={rule.host_regex}>
								{rule.host_regex}
							</span>
							{rule.enabled === 0 && (
								<button
									type="button"
									className="icon-btn"
									aria-label="Enable rule"
									title="enable rule"
									onClick={() =>
										run(
											(async () => {
												await api.toggleScope(rule.id, true);
												await refresh();
											})(),
										)
									}
								>
									<Icon name="play" size={13} />
								</button>
							)}
							{rule.enabled === 1 && (
								<button
									type="button"
									className="icon-btn"
									aria-label="Disable rule"
									title="disable rule"
									onClick={() =>
										run(
											(async () => {
												await api.toggleScope(rule.id, false);
												await refresh();
											})(),
										)
									}
								>
									<Icon name="minus" size={13} />
								</button>
							)}
							<button
								type="button"
								className="icon-btn"
								aria-label="Remove rule"
								title="remove rule (prunes its in-scope flows)"
								onClick={() =>
									run(
										(async () => {
											await api.deleteScope(rule.id);
											await refresh();
											onFlowsChanged();
										})(),
									)
								}
							>
								<Icon name="x" size={13} />
							</button>
						</div>
					))
				)}
			</div>
		</div>
	);
}
