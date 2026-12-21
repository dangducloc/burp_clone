import { useCallback, useState } from "react";
import { api } from "../lib/api";
import type { ChainDetail } from "../lib/types";
import { ChainMeta, ChainRoutes, fmt, STEP_BADGE } from "./ChainContractView";

/**
 * The one-screen display + operator actions for one run (Stage 5): contract
 * metadata, route lists, the typed plan-hash acknowledgement required before
 * Approve, per-step outcomes, unknown-step resolution (crash recovery) and
 * the honest provenance line. Approve/deny/resolve are OPERATOR actions —
 * no MCP tool reaches this surface (I-32).
 */
export function ChainRunDetail({
	detail,
	run,
	refresh,
}: {
	detail: ChainDetail;
	run: (p: Promise<unknown>) => void;
	refresh: () => Promise<void>;
}) {
	const runHeader = detail.run;
	const contract = runHeader.contract;
	// typed acknowledgement: the operator types the reviewed plan hash back
	const [ack, setAck] = useState("");
	const [writeAck, setWriteAck] = useState(false);
	const [probeAck, setProbeAck] = useState(false);
	const [resolveStepId, setResolveStepId] = useState("");
	const [resolveOutcome, setResolveOutcome] = useState<
		"succeeded" | "failed" | "abort"
	>("failed");
	const [resolveReason, setResolveReason] = useState("");

	const approve = useCallback(() => {
		run(
			(async () => {
				await api.approveChain(runHeader.id, {
					contract_hash: runHeader.contract_hash,
					plan_hash: runHeader.plan_hash,
					approver_ref: "operator@ui",
					channel: "ui",
				});
				await refresh();
			})(),
		);
	}, [runHeader, refresh, run]);

	const act = useCallback(
		(action: "deny" | "cancel" | "run") => {
			run(
				(async () => {
					if (action === "deny") await api.denyChain(runHeader.id);
					else if (action === "cancel") await api.cancelChain(runHeader.id);
					else await api.runChain(runHeader.id);
					await refresh();
				})(),
			);
		},
		[runHeader, refresh, run],
	);

	const resolve = useCallback(() => {
		if (resolveReason.trim() === "") return;
		run(
			(async () => {
				await api.resolveChainStep(
					runHeader.id,
					resolveStepId,
					resolveOutcome,
					resolveReason,
				);
				setResolveReason("");
				await refresh();
			})(),
		);
	}, [runHeader, resolveStepId, resolveOutcome, resolveReason, refresh, run]);

	const verify = useCallback(() => {
		run(
			(async () => {
				const result = await api.verifyChain(runHeader.id);
				window.alert(
					result.valid
						? `run #${result.run_id}: integrity verified (hashes + intent audits)`
						: `run #${result.run_id} problems:\n${result.problems.join("\n")}`,
				);
			})(),
		);
	}, [runHeader, run]);

	const unknownSteps = detail.steps.filter((step) => step.status === "unknown");
	const needsWriteAck = contract.write_budget > 0;
	const needsProbeAck = contract.probe_budget > 0;
	const canApprove =
		ack === runHeader.plan_hash &&
		(!needsWriteAck || writeAck) &&
		(!needsProbeAck || probeAck);

	return (
		<>
			<div className="pane-head">
				<span>
					Chain #{runHeader.id} — {runHeader.status}
				</span>
				<span className="detail-actions">
					{runHeader.status === "pending-approval" && (
						<>
							<button
								type="button"
								className="primary"
								disabled={!canApprove}
								onClick={approve}
							>
								Approve
							</button>
							<button type="button" onClick={() => act("deny")}>
								Deny
							</button>
						</>
					)}
					{(runHeader.status === "approved" ||
						runHeader.status === "needs-resolution") && (
						<>
							<button type="button" onClick={() => act("run")}>
								Run / Resume
							</button>
							<button type="button" onClick={() => act("cancel")}>
								Stop
							</button>
						</>
					)}
					{runHeader.status === "running" && (
						<button type="button" onClick={() => act("cancel")}>
							Stop
						</button>
					)}
					<button type="button" onClick={verify}>
						Verify
					</button>
				</span>
			</div>
			<div className="case-body">
				<ChainMeta run={runHeader} />
				<div className="section-head">Allowlists / deny list</div>
				<ChainRoutes contract={contract} />
				{runHeader.status === "pending-approval" && (
					<div className="chain-approve">
						<p className="chain-warn">
							Approval is provenance-recorded, not proven: the run is approved
							as channel=ui, but a same-user agent (Posture B) can reach this UI
							— treat approval as procedural unless the approver credential sits
							outside the agent's reach.
						</p>
						<label className="chain-ack">
							Type the full plan_hash to confirm you reviewed this exact plan:{" "}
							<input
								className="mono"
								value={ack}
								onChange={(e) => setAck(e.target.value)}
								placeholder={runHeader.plan_hash}
								spellCheck={false}
							/>
						</label>
						{needsWriteAck && (
							<label className="chain-ack">
								<input
									type="checkbox"
									checked={writeAck}
									onChange={(e) => setWriteAck(e.target.checked)}
								/>
								Allow {contract.write_budget} write request(s) — explicit
								acknowledgement required
							</label>
						)}
						{needsProbeAck && (
							<label className="chain-ack">
								<input
									type="checkbox"
									checked={probeAck}
									onChange={(e) => setProbeAck(e.target.checked)}
								/>
								Allow {contract.probe_budget} active probe(s) — explicit
								acknowledgement required
							</label>
						)}
					</div>
				)}
				<div className="section-head">Steps</div>
				<ul className="case-timeline">
					{detail.steps.map((step) => (
						<li key={step.step_id} className="case-ev">
							<span className="role-chip proof">{step.kind}</span>
							<span className={STEP_BADGE[step.status]}>{step.status}</span>
							<span className="case-ev-line">
								{step.step_id}
								{step.flow_id !== null && ` → flow #${step.flow_id}`}
								{step.error !== null && ` — ${step.error}`}
							</span>
						</li>
					))}
				</ul>
				{unknownSteps.length > 0 && (
					<div className="chain-resolve">
						<div className="section-head">
							Resolve unknown steps (crash recovery)
						</div>
						<select
							value={resolveStepId}
							onChange={(e) => setResolveStepId(e.target.value)}
						>
							<option value="">step…</option>
							{unknownSteps.map((step) => (
								<option key={step.step_id} value={step.step_id}>
									{step.step_id}
								</option>
							))}
						</select>
						<select
							value={resolveOutcome}
							onChange={(e) =>
								setResolveOutcome(e.target.value as typeof resolveOutcome)
							}
						>
							<option value="succeeded">succeeded</option>
							<option value="failed">failed</option>
							<option value="abort">abort</option>
						</select>
						<input
							placeholder="reason (required, audited)"
							value={resolveReason}
							onChange={(e) => setResolveReason(e.target.value)}
						/>
						<button
							type="button"
							className="primary"
							disabled={resolveStepId === "" || resolveReason.trim() === ""}
							onClick={resolve}
						>
							Resolve
						</button>
						<p className="chain-warn">
							No auto-retry: an unresolved unknown step blocks the run in
							needs-resolution until an operator decides.
						</p>
					</div>
				)}
				{runHeader.approval_channel !== null && (
					<p className="chain-provenance">
						Approved via {runHeader.approval_channel} by{" "}
						{runHeader.approval_ref} at{" "}
						{fmt(runHeader.approved_ms ?? runHeader.created_ms)}
					</p>
				)}
			</div>
		</>
	);
}
