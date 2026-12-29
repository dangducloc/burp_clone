import { useCallback, useEffect, useState } from "react";
import { api } from "../lib/api";
import type { MrrRule } from "../lib/types";

interface Props {
	/** Surfaces async failures to the app-wide error banner. */
	run: (p: Promise<unknown>) => void;
}

const TARGETS: MrrRule["target"][] = [
	"request",
	"response",
	"header",
	"body",
	"ws_client_to_server",
	"ws_server_to_client",
];

/** Match & Replace editor (M5): RE2 rules applied per direction, in
 * order_index order, before the intercept gate. */
export function RulesTab({ run }: Props) {
	const [rules, setRules] = useState<MrrRule[]>([]);
	const [target, setTarget] = useState<MrrRule["target"]>("request");
	const [regex, setRegex] = useState("");
	const [replacement, setReplacement] = useState("");

	const refresh = useCallback(async () => {
		setRules((await api.listRules()).rules);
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
				maxWidth: 760,
				overflowY: "auto",
			}}
		>
			<div style={{ display: "flex", gap: 6 }}>
				<select
					value={target}
					onChange={(e) => setTarget(e.target.value as MrrRule["target"])}
				>
					{TARGETS.map((t) => (
						<option key={t} value={t}>
							{t}
						</option>
					))}
				</select>
				<input
					placeholder="regex (RE2), e.g. User-Agent: [^\r\n]*"
					value={regex}
					onChange={(e) => setRegex(e.target.value)}
					style={{ flex: 1 }}
				/>
				<input
					placeholder="replacement"
					value={replacement}
					onChange={(e) => setReplacement(e.target.value)}
					style={{ width: 180 }}
				/>
				<button
					type="button"
					onClick={() => {
						if (regex === "") return;
						setRegex("");
						setReplacement("");
						run(
							(async () => {
								await api.addRule({
									target,
									regex,
									replacement: replacement === "" ? undefined : replacement,
								});
								await refresh();
							})(),
						);
					}}
				>
					Add rule
				</button>
			</div>
			{rules.length === 0 && (
				<p className="muted">no rules — traffic passes through unchanged</p>
			)}
			{rules.map((rule) => (
				<div
					key={rule.id}
					style={{ display: "flex", gap: 8, alignItems: "center" }}
				>
					<span className="muted" style={{ width: 28 }}>
						#{rule.id}
					</span>
					<span className={`badge ${rule.enabled === 1 ? "in" : "out"}`}>
						{rule.target}
					</span>
					<code style={{ flex: 1 }}>{rule.regex}</code>
					<span className="muted">→</span>
					<code>{rule.replacement}</code>
					<button
						type="button"
						onClick={() =>
							run(
								(async () => {
									await api.patchRule(rule.id, rule.enabled === 0);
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
									await api.deleteRule(rule.id);
									await refresh();
								})(),
							)
						}
					>
						delete
					</button>
				</div>
			))}
			<p className="muted">
				Patterns run on RE2 (linear time, no backtracking) — lookaheads and
				backreferences are rejected. Header rules touch only head bytes, body
				rules only the body; Content-Length is recalculated when the length
				changes. Rules apply before the intercept gate.
			</p>
		</div>
	);
}
