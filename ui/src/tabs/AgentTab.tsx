import { useCallback, useEffect, useState } from "react";
import { Markdown } from "../components/Markdown";
import { api } from "../lib/api";
import { Icon } from "../lib/icons";
import type { AgentStep, AgentTask } from "../lib/types";

/**
 * The multi-step agent (post-MVP backlog, ADR-20).
 *
 * A task is one goal the agent works on its own: it chains the read tools
 * across rounds and lands a structured report. The tab shows the journal as
 * it fills — the run streams step events, the list re-reads on every bump.
 * Tasks are read-only by construction: the model never sees a send tool,
 * so nothing here can touch a target (writes stay in Chat, behind the
 * confirmation card).
 */

const STATUS_CLASS: Record<AgentTask["status"], string> = {
	pending: "agent-st-pending",
	running: "agent-st-running",
	done: "agent-st-done",
	error: "agent-st-error",
	cancelled: "agent-st-cancelled",
};

const STEP_CLASS: Record<AgentStep["kind"], string> = {
	"tool-call": "agent-step-call",
	"tool-result": "agent-step-result",
	report: "agent-step-report",
};

export function AgentTab({
	run,
	version,
}: {
	run: (p: Promise<unknown>) => void;
	/** Bumped when the engine reports task progress. */
	version: number;
}) {
	const [goal, setGoal] = useState("");
	const [stepLimit, setStepLimit] = useState("25");
	const [tasks, setTasks] = useState<AgentTask[]>([]);
	const [activeId, setActiveId] = useState<number | null>(null);
	const [detail, setDetail] = useState<{
		task: AgentTask;
		steps: AgentStep[];
	} | null>(null);
	const [error, setError] = useState<string | null>(null);

	const refreshTasks = useCallback(async () => {
		const data = await api.listAgentTasks();
		setTasks(data.tasks);
		setActiveId((current) => current ?? data.tasks[0]?.id ?? null);
	}, []);

	// every agent event bumps `version`: the list and the open journal follow
	// the run without polling
	useEffect(() => {
		void version;
		run(refreshTasks());
	}, [refreshTasks, run, version]);

	useEffect(() => {
		// `version` is the re-read trigger when the engine reports progress
		void version;
		if (activeId === null) {
			setDetail(null);
			return;
		}
		run(
			api
				.getAgentTask(activeId)
				.then((data) => setDetail(data))
				.catch(() => setDetail(null)),
		);
	}, [activeId, version, run]);

	const launch = useCallback(() => {
		if (goal.trim() === "") return;
		setError(null);
		const parsedLimit = Number(stepLimit);
		run(
			api
				.createAgentTask({
					goal: goal.trim(),
					...(Number.isInteger(parsedLimit) && parsedLimit > 0
						? { step_limit: parsedLimit }
						: {}),
				})
				.then((data) => {
					setGoal("");
					setActiveId(data.task.id);
					return refreshTasks();
				})
				.catch((err: unknown) =>
					setError(err instanceof Error ? err.message : String(err)),
				),
		);
	}, [goal, stepLimit, refreshTasks, run]);

	const cancel = useCallback(
		(id: number) => {
			run(
				api
					.cancelAgentTask(id)
					.then(() => refreshTasks())
					.catch(() => undefined),
			);
		},
		[refreshTasks, run],
	);

	const remove = useCallback(
		(id: number) => {
			run(
				api
					.deleteAgentTask(id)
					.then(() => {
						setActiveId((current) => (current === id ? null : current));
						return refreshTasks();
					})
					.catch(() => undefined),
			);
		},
		[refreshTasks, run],
	);

	return (
		<div className="agent-root">
			<div className="agent-col">
				<div className="agent-composer">
					<div className="agent-head">
						New task
						<span className="muted">
							read-only — the agent never sends requests
						</span>
					</div>
					<textarea
						className="agent-goal"
						placeholder="e.g. Map every authentication endpoint in the recorded traffic and summarise how sessions are issued"
						value={goal}
						rows={3}
						onChange={(e) => setGoal(e.target.value)}
					/>
					<div className="agent-row">
						<label className="agent-field" htmlFor="agent-steps">
							step budget
							<input
								id="agent-steps"
								type="number"
								min={1}
								max={100}
								value={stepLimit}
								onChange={(e) => setStepLimit(e.target.value)}
							/>
						</label>
						<button
							type="button"
							onClick={launch}
							disabled={goal.trim() === ""}
						>
							Launch task
						</button>
					</div>
					{error !== null && <div className="agent-error">{error}</div>}
				</div>

				<div className="agent-list">
					{tasks.map((task) => {
						const busy = task.status === "running" || task.status === "pending";
						return (
							<div
								key={task.id}
								className={`agent-task ${task.id === activeId ? "sel" : ""}`}
							>
								<button
									type="button"
									className="agent-task-main"
									aria-current={task.id === activeId ? "true" : undefined}
									onClick={() => setActiveId(task.id)}
								>
									<span className={`agent-status ${STATUS_CLASS[task.status]}`}>
										{task.status}
									</span>
									<span className="agent-goal-text">{task.goal}</span>
									<span className="muted">
										{task.steps_used}/{task.step_limit} steps
									</span>
								</button>
								{busy ? (
									<button
										type="button"
										className="icon-btn agent-act-btn"
										aria-label="Cancel task"
										title="Cancel task"
										onClick={() => cancel(task.id)}
									>
										<Icon name="x" size={10} />
									</button>
								) : (
									<button
										type="button"
										className="icon-btn agent-act-btn"
										aria-label="Delete task"
										title="Delete task"
										onClick={() => remove(task.id)}
									>
										<Icon name="x" size={10} />
									</button>
								)}
							</div>
						);
					})}
					{tasks.length === 0 && (
						<div className="agent-empty muted">
							No tasks yet — describe a goal above.
						</div>
					)}
				</div>
			</div>

			<div className="agent-detail">
				{detail === null ? (
					<div className="agent-empty muted">Select a task.</div>
				) : (
					<>
						<div className="agent-detail-head">
							<span
								className={`agent-status ${STATUS_CLASS[detail.task.status]}`}
							>
								{detail.task.status}
							</span>
							<span className="agent-goal-text">{detail.task.goal}</span>
							{detail.task.usage !== null && (
								<span className="muted">
									{detail.task.usage.rounds} rounds ·{" "}
									{detail.task.usage.promptTokens +
										detail.task.usage.completionTokens}{" "}
									tokens
								</span>
							)}
						</div>
						{detail.task.error !== null && (
							<div className="agent-error">{detail.task.error}</div>
						)}
						<div className="agent-journal">
							{detail.steps.map((step) =>
								step.kind === "report" ? (
									<div key={step.id} className="agent-report">
										<div className="agent-report-label">report</div>
										<Markdown text={step.content} />
									</div>
								) : (
									<div
										key={step.id}
										className={`agent-step ${STEP_CLASS[step.kind]}`}
									>
										<span className="agent-step-name">
											{step.kind === "tool-call" ? "→" : "←"} {step.name ?? ""}
										</span>
										<span className="agent-step-content">{step.content}</span>
									</div>
								),
							)}
							{detail.steps.length === 0 &&
								detail.task.status === "running" && (
									<div className="agent-empty muted">Working…</div>
								)}
						</div>
					</>
				)}
			</div>
		</div>
	);
}
