import { useCallback, useEffect, useState } from "react";
import { api } from "../lib/api";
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

	const refresh = useCallback(async () => {
		setRules((await api.listScope()).rules);
	}, []);

	useEffect(() => {
		run(refresh());
	}, [refresh, run]);

	return (
		<div
			style={{
				padding: 10,
				display: "flex",
				flexDirection: "column",
				gap: 10,
				maxWidth: 700,
			}}
		>
			<div style={{ display: "flex", gap: 6 }}>
				<select
					value={kind}
					onChange={(e) => setKind(e.target.value as "include" | "exclude")}
				>
					<option value="include">include</option>
					<option value="exclude">exclude</option>
				</select>
				<input
					placeholder="host regex, e.g. .*\.lab\.local"
					value={regex}
					onChange={(e) => setRegex(e.target.value)}
					style={{ flex: 1 }}
				/>
				<button
					type="button"
					onClick={() => {
						if (regex === "") return;
						const host_regex = regex;
						setRegex("");
						run(
							(async () => {
								await api.addScope({ kind, host_regex });
								await refresh();
							})(),
						);
					}}
				>
					Add rule
				</button>
			</div>
			{rules.map((rule) => (
				<div
					key={rule.id}
					style={{ display: "flex", gap: 8, alignItems: "center" }}
				>
					<span className={`badge ${rule.enabled === 1 ? "in" : "out"}`}>
						{rule.kind}
					</span>
					<span style={{ flex: 1 }}>{rule.host_regex}</span>
					<button
						type="button"
						onClick={() =>
							run(
								(async () => {
									await api.toggleScope(rule.id, rule.enabled === 0);
									await refresh();
								})(),
							)
						}
					>
						{rule.enabled === 1 ? "disable" : "enable"}
					</button>
					<button
						type="button"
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
						delete
					</button>
				</div>
			))}
			<p className="muted">
				Empty scope = every manually browsed request is forwarded but flagged
				out-of-scope; Repeater/agent traffic is hard-blocked (ADR-9).
			</p>
		</div>
	);
}
