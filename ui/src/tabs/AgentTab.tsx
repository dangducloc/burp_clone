import { useCallback, useEffect, useState } from "react";
import { api } from "../lib/api";
import type { AgentDef, AgentDefInput } from "../lib/types";

const emptyForm: AgentDefInput = {
	name: "",
	description: "",
	system_prompt:
		"You are a security-testing assistant. Answer from recorded HTTP traffic, cite flow ids, and require evidence before claiming a finding.",
	write_enabled: false,
	max_rounds: 12,
	output_budget_bytes: 16384,
};

/**
 * Agent definitions are reusable Chat personas. The tab manages them; a Chat
 * session selects one and the engine applies its prompt/tool policy.
 */
export function AgentTab({ run }: { run: (p: Promise<unknown>) => void }) {
	const [agents, setAgents] = useState<AgentDef[]>([]);
	const [selectedId, setSelectedId] = useState<number | null>(null);
	const [form, setForm] = useState<AgentDefInput>(emptyForm);
	const [editing, setEditing] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const refresh = useCallback(async () => {
		const data = await api.listAgents();
		setAgents(data.agents);
		setSelectedId((current) => current ?? data.agents[0]?.id ?? null);
	}, []);

	useEffect(() => {
		run(refresh());
	}, [refresh, run]);

	useEffect(() => {
		if (selectedId === null) {
			setForm(emptyForm);
			setEditing(false);
			return;
		}
		run(
			api
				.getAgent(selectedId)
				.then(({ agent }) =>
					setForm({
						name: agent.name,
						description: agent.description,
						system_prompt: agent.system_prompt,
						write_enabled: agent.write_enabled,
						max_rounds: agent.max_rounds,
						output_budget_bytes: agent.output_budget_bytes,
					}),
				)
				.catch(() => setSelectedId(null)),
		);
	}, [selectedId, run]);

	const save = () => {
		if (form.name.trim() === "" || form.system_prompt.trim() === "") return;
		const body: AgentDefInput = {
			...form,
			name: form.name.trim(),
			description: form.description.trim(),
			system_prompt: form.system_prompt.trim(),
		};
		setError(null);
		run(
			(editing && selectedId !== null
				? api.updateAgent(selectedId, body)
				: api.createAgent(body)
			)
				.then(({ agent }) => {
					setSelectedId(agent.id);
					return refresh();
				})
				.catch((err: unknown) =>
					setError(err instanceof Error ? err.message : String(err)),
				),
		);
	};

	const remove = (id: number) => {
		run(
			api
				.deleteAgent(id)
				.then(() => {
					setSelectedId(null);
					return refresh();
				})
				.catch((err: unknown) =>
					setError(err instanceof Error ? err.message : String(err)),
				),
		);
	};

	const startNew = () => {
		setSelectedId(null);
		setForm(emptyForm);
		setEditing(false);
	};

	return (
		<div className="agent-root">
			<div className="agent-col">
				<div className="agent-composer">
					<div className="agent-head">
						Agent definitions
						<span className="muted">
							selected by Chat · writes still need the session lock
						</span>
					</div>
					<div className="agent-list">
						{agents.map((agent) => (
							<div
								key={agent.id}
								className={`agent-task ${agent.id === selectedId ? "sel" : ""}`}
							>
								<button
									type="button"
									className="agent-task-main"
									aria-current={agent.id === selectedId ? "true" : undefined}
									onClick={() => setSelectedId(agent.id)}
								>
									<span
										className={`agent-status ${
											agent.write_enabled ? "agent-st-running" : "agent-st-done"
										}`}
									>
										{agent.write_enabled ? "write" : "read"}
									</span>
									<span className="agent-goal-text">{agent.name}</span>
									<span className="muted">
										{agent.max_rounds} rounds ·{" "}
										{Math.round(agent.output_budget_bytes / 1024)} KB
									</span>
								</button>
								<button
									type="button"
									className="icon-btn agent-act-btn"
									aria-label={`Delete ${agent.name}`}
									title="Delete agent definition"
									onClick={() => remove(agent.id)}
								>
									×
								</button>
							</div>
						))}
						{agents.length === 0 && (
							<div className="agent-empty muted">No agent definitions yet.</div>
						)}
					</div>
					<button type="button" onClick={startNew}>
						New definition
					</button>
				</div>
			</div>

			<div className="agent-detail">
				<div className="agent-detail-head">
					<span>{editing ? "Edit definition" : "New definition"}</span>
					{selectedId !== null && (
						<button type="button" onClick={startNew}>
							clear
						</button>
					)}
				</div>
				<div className="agent-composer">
					<label className="agent-field" htmlFor="agent-name">
						name
						<input
							id="agent-name"
							value={form.name}
							onChange={(e) =>
								setForm((prev) => ({ ...prev, name: e.target.value }))
							}
						/>
					</label>
					<label className="agent-field" htmlFor="agent-description">
						description
						<input
							id="agent-description"
							value={form.description}
							onChange={(e) =>
								setForm((prev) => ({ ...prev, description: e.target.value }))
							}
						/>
					</label>
					<label className="agent-field" htmlFor="agent-prompt">
						system prompt
						<textarea
							id="agent-prompt"
							className="agent-goal"
							rows={7}
							value={form.system_prompt}
							onChange={(e) =>
								setForm((prev) => ({ ...prev, system_prompt: e.target.value }))
							}
						/>
					</label>
					<div className="agent-row">
						<label className="agent-field" htmlFor="agent-rounds">
							max rounds
							<input
								id="agent-rounds"
								type="number"
								min={1}
								max={50}
								value={form.max_rounds}
								onChange={(e) =>
									setForm((prev) => ({
										...prev,
										max_rounds: Number(e.target.value),
									}))
								}
							/>
						</label>
						<label className="agent-field" htmlFor="agent-budget">
							output budget (bytes)
							<input
								id="agent-budget"
								type="number"
								min={1024}
								max={131072}
								step={1024}
								value={form.output_budget_bytes}
								onChange={(e) =>
									setForm((prev) => ({
										...prev,
										output_budget_bytes: Number(e.target.value),
									}))
								}
							/>
						</label>
						<label className="agent-field agent-checkbox">
							<input
								type="checkbox"
								checked={form.write_enabled === true}
								onChange={(e) =>
									setForm((prev) => ({
										...prev,
										write_enabled: e.target.checked,
									}))
								}
							/>
							allow write tools
						</label>
					</div>
					{error !== null && <div className="agent-error">{error}</div>}
					<button
						type="button"
						onClick={save}
						disabled={
							form.name.trim() === "" || form.system_prompt.trim() === ""
						}
					>
						{editing ? "Save definition" : "Create definition"}
					</button>
				</div>
			</div>
		</div>
	);
}
