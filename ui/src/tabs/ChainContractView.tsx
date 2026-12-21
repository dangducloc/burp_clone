import type { ChainContract, ChainRunHeader, ChainStep } from "../lib/types";

/** Human order for the queue: what needs the operator first sorts first. */
export const STATUS_ORDER = [
	"needs-resolution",
	"pending-approval",
	"running",
	"approved",
	"completed",
	"cancelled",
	"denied",
	"expired",
] as const;

export const RUN_STATUSES = [
	"pending-approval",
	"approved",
	"running",
	"completed",
	"cancelled",
	"denied",
	"expired",
	"needs-resolution",
] as const;

export const STEP_BADGE: Record<ChainStep["status"], string> = {
	pending: "badge",
	intent: "badge warn",
	complete: "badge in",
	failed: "badge out",
	aborted: "badge out",
	refused: "badge out",
	unknown: "badge warn",
};

export const fmt = (ms: number): string => new Date(ms).toLocaleString();

/** The four route lists, one row each — metadata only, no request bytes. */
export function ChainRoutes({ contract }: { contract: ChainContract }) {
	return (
		<>
			{(
				[
					["read_allowlist", contract.read_allowlist],
					["write_allowlist", contract.write_allowlist],
					["probe_allowlist", contract.probe_allowlist],
					["deny_routes", contract.deny_routes],
				] as const
			).map(([label, entries]) => (
				<div key={label} className="chain-routes">
					<span className="chain-routes-label">{label}</span>
					{entries.length === 0 && <em>(empty)</em>}
					{entries.map((entry) => (
						<code key={`${label}-${entry}`}>{entry}</code>
					))}
				</div>
			))}
		</>
	);
}

/** Contract metadata block of the one-screen approval display. */
export function ChainMeta({ run }: { run: ChainRunHeader }) {
	const contract = run.contract;
	return (
		<dl className="chain-meta">
			<dt>target</dt>
			<dd className="mono">{contract.target}</dd>
			<dt>mode</dt>
			<dd>
				{contract.mode}
				{contract.lab_targets.length > 0 &&
					` (lab targets: ${contract.lab_targets.join(", ")})`}
			</dd>
			<dt>actor</dt>
			<dd>{run.actor}</dd>
			<dt>contract_hash</dt>
			<dd className="mono">{run.contract_hash}</dd>
			<dt>plan_hash</dt>
			<dd className="mono">{run.plan_hash}</dd>
			<dt>created</dt>
			<dd>{fmt(run.created_ms)}</dd>
			<dt>expires</dt>
			<dd>{fmt(run.expires_at_ms)}</dd>
			<dt>budgets</dt>
			<dd>
				sends {run.sends_used}/{contract.max_sends} · write {run.write_used}/
				{contract.write_budget} · probe {run.probe_used}/{contract.probe_budget}
			</dd>
		</dl>
	);
}
