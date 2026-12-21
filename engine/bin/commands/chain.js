// `bc chain` — the operator chain surface (Phase 3 Stage 5).
//
// pending/show/approve/deny/resolve/run/cancel/verify against the live
// engine's /v1/chains endpoints, authenticated with the runtime credential.
// Approval and step resolution are OPERATOR actions (channel=cli recorded) —
// no MCP tool can approve, deny or resolve (I-32). `show` is the fallback
// approval queue's one screen: target, mode, allowlists/deny list, budgets,
// limits, steps and BOTH hashes; `approve` requires the operator to type back
// a prefix of the reviewed plan hash and, for nonzero write/probe budgets,
// an explicit --allow-write/--allow-probe acknowledgement.
import { findLiveEngines, pidAlive } from "../../api/mcp_discovery.js";
import { readApiRuntimeState } from "../../api/runtime.js";
import { flagValue } from "../cli.js";

const USAGE = `usage: bc chain <command> [--port N]
  pending                     list runs waiting for approval (and others)
  show <run-id>               one-screen contract display (approve/deny reads this)
  approve <run-id> --reviewed <plan-hash-prefix>
       [--allow-write] [--allow-probe] [--note ref]
                              approve the exact contract+plan hashes (channel=cli)
  deny <run-id> [--reason]    deny a pending run
  resolve <run-id> <step-id> <succeeded|failed|abort> --reason <text>
                              resolve an unknown step after a crash (audited)
  run <run-id>                run/resume an approved chain (never duplicates steps)
  cancel <run-id>             stop a run between steps
  verify <run-id>             recompute hashes + intent audits`;

/** @param {string[]} argv */
function engineFor(argv) {
	const portRaw = flagValue(argv, "--port");
	const port = portRaw === undefined ? undefined : Number(portRaw);
	if (port !== undefined) {
		const state = readApiRuntimeState(port);
		if (state === null || !pidAlive(state.pid)) {
			console.error(
				`chain: engine-not-running: no live engine on port ${port}`,
			);
			process.exitCode = 2;
			return null;
		}
		return { engineUrl: state.engineUrl, credential: state.credential };
	}
	const live = findLiveEngines({});
	if (live.length === 0) {
		console.error(
			"chain: no live engine found — start it with `bc serve` (or pass --port)",
		);
		process.exitCode = 2;
		return null;
	}
	if (live.length > 1) {
		console.error(
			`chain: multiple-engines: ${live.length} live engines; pass --port to pick one`,
		);
		process.exitCode = 2;
		return null;
	}
	const only = /** @type {import("../../api/mcp_discovery.js").LiveEngine} */ (
		live[0]
	);
	return { engineUrl: only.engineUrl, credential: only.credential };
}

/**
 * @param {{ engineUrl: string, credential: string }} engine
 * @param {string} method
 * @param {string} path
 * @param {unknown} [body]
 * @returns {Promise<Record<string, any> | undefined>}
 */
async function call(engine, method, path, body) {
	/** @type {RequestInit} */
	const init = {
		method,
		headers: {
			authorization: `Bearer ${engine.credential}`,
			...(body === undefined ? {} : { "content-type": "application/json" }),
		},
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	};
	/** @type {Response} */
	let res;
	try {
		res = await fetch(`${engine.engineUrl}${path}`, init);
	} catch (err) {
		console.error(
			`chain: engine unreachable: ${err instanceof Error ? err.message : String(err)}`,
		);
		process.exitCode = 2;
		return undefined;
	}
	const text = await res.text();
	let parsed = /** @type {unknown} */ (undefined);
	try {
		parsed = JSON.parse(text);
	} catch {
		parsed = text;
	}
	if (!res.ok) {
		const message =
			typeof parsed === "object" && parsed !== null && "message" in parsed
				? String(/** @type {Record<string, unknown>} */ (parsed).message ?? "")
				: text;
		console.error(`chain: ${res.status} ${message}`);
		process.exitCode = 1;
		return undefined;
	}
	return /** @type {Record<string, any>} */ (parsed);
}

/** @param {unknown} value */
const json = (value) => JSON.stringify(value, null, 2);

/**
 * The one-screen approval display (Stage 5): everything the operator must
 * see before approving — target, mode, allowlists/deny list, budgets, limits,
 * expiry, steps and both hashes — plus the honest provenance warnings.
 * @param {Record<string, any>} chain getChain() output
 */
function renderShow(chain) {
	const run = chain.run;
	const contract = run.contract;
	const lines = [
		`chain run #${run.id} — ${run.status}`,
		`  target:       ${contract.target}`,
		`  mode:         ${contract.mode}${(contract.lab_targets ?? []).length > 0 ? ` (lab targets: ${contract.lab_targets.join(", ")})` : ""}`,
		`  actor:        ${run.actor}`,
		`  contract_hash ${run.contract_hash}`,
		`  plan_hash     ${run.plan_hash}`,
		`  created:      ${new Date(run.created_ms).toISOString()}`,
		`  expires:      ${new Date(run.expires_at_ms).toISOString()}`,
		`  budgets:      sends ${run.sends_used}/${contract.max_sends} · write ${run.write_used}/${contract.write_budget} · probe ${run.probe_used}/${contract.probe_budget}`,
		`  limits:       max_steps ${contract.max_steps} · max_wall_ms ${contract.max_wall_ms}`,
		"  read_allowlist:",
		...(contract.read_allowlist ?? []).map(
			(/** @type {string} */ r) => `    ${r}`,
		),
		"  write_allowlist:",
		...(contract.write_allowlist ?? []).map(
			(/** @type {string} */ r) => `    ${r}`,
		),
		"  probe_allowlist:",
		...(contract.probe_allowlist ?? []).map(
			(/** @type {string} */ r) => `    ${r}`,
		),
		"  deny_routes:",
		...(contract.deny_routes ?? []).map(
			(/** @type {string} */ r) => `    ${r}`,
		),
		"  steps:",
	];
	for (const step of chain.steps) {
		lines.push(
			`    ${step.step_id} [${step.kind}] ${step.status}${step.flow_id === null ? "" : ` flow #${step.flow_id}`}${step.error === null ? "" : ` — ${step.error}`}`,
		);
	}
	if (run.approval_channel !== null) {
		lines.push(
			`  approval:     channel=${run.approval_channel} ref=${run.approval_ref} at ${new Date(run.approved_ms).toISOString()}`,
		);
	}
	lines.push(
		"  NOTE: approval provenance is recorded, not proven: an auto-accepting",
		"  MCP client cannot reach this command, but a same-user agent (Posture B)",
		"  can — local approval stays procedural unless the approver credential",
		"  sits outside the agent's reach (docs/threat-model.md).",
	);
	return lines.join("\n");
}

/** @param {Record<string, any>} run */
function renderQueueRow(run) {
	const counts = `${run.step_count} steps`;
	const flags = [
		run.steps_pending > 0 ? `${run.steps_pending} pending` : null,
		run.steps_unknown > 0 ? `${run.steps_unknown} UNKNOWN` : null,
		run.steps_refused > 0 ? `${run.steps_refused} refused` : null,
	].filter((entry) => entry !== null);
	return `#${run.id} [${run.status}] ${run.actor} target-in-contract ${counts}${flags.length > 0 ? ` (${flags.join(", ")})` : ""} planned ${new Date(run.created_ms).toISOString()}`;
}

/**
 * @param {string[]} argv
 */
export async function chainCommand(argv) {
	const action = argv[1];
	if (action === undefined || action === "-h" || action === "--help") {
		console.log(USAGE);
		if (action === undefined) process.exitCode = 1;
		return;
	}
	const engine = engineFor(argv);
	if (engine === null) return;
	const positional = argv.filter(
		(entry, index) =>
			index >= 2 &&
			!entry.startsWith("-") &&
			entry !== flagValue(argv, "--port") &&
			entry !== flagValue(argv, "--reviewed") &&
			entry !== flagValue(argv, "--reason") &&
			entry !== flagValue(argv, "--note"),
	);

	if (action === "pending") {
		const listed = await call(
			engine,
			"GET",
			"/v1/chains?status=pending-approval",
		);
		if (listed === undefined) return;
		if (listed.runs.length === 0) {
			console.log("no runs pending approval");
			return;
		}
		for (const run of listed.runs) console.log(renderQueueRow(run));
		return;
	}

	const id = Number(positional[0]);
	if (!Number.isInteger(id) || id <= 0) {
		console.error(`chain: ${action} requires a run id`);
		process.exitCode = 1;
		return;
	}

	if (action === "show") {
		const chain = await call(engine, "GET", `/v1/chains/${id}`);
		if (chain === undefined) return;
		console.log(renderShow(chain));
		return;
	}

	if (action === "approve") {
		const chain = await call(engine, "GET", `/v1/chains/${id}`);
		if (chain === undefined) return;
		console.log(renderShow(chain));
		const planHash = String(chain.run.plan_hash);
		const reviewed = flagValue(argv, "--reviewed");
		if (reviewed === undefined || !planHash.startsWith(reviewed)) {
			console.error(
				`chain: typed acknowledgement required — pass --reviewed <first chars of plan_hash ${planHash}> after reviewing the screen above`,
			);
			process.exitCode = 1;
			return;
		}
		const contract = chain.run.contract;
		if (
			Number(contract.write_budget ?? 0) > 0 &&
			!argv.includes("--allow-write")
		) {
			console.error(
				`chain: contract allows ${contract.write_budget} write request(s) — pass --allow-write to acknowledge explicitly`,
			);
			process.exitCode = 1;
			return;
		}
		if (
			Number(contract.probe_budget ?? 0) > 0 &&
			!argv.includes("--allow-probe")
		) {
			console.error(
				`chain: contract allows ${contract.probe_budget} active probe(s) — pass --allow-probe to acknowledge explicitly`,
			);
			process.exitCode = 1;
			return;
		}
		const note = flagValue(argv, "--note");
		const approved = await call(engine, "POST", `/v1/chains/${id}/approve`, {
			contract_hash: chain.run.contract_hash,
			plan_hash: planHash,
			approver_ref: `operator@cli${note === undefined ? "" : ` (${note})`}`,
			channel: "cli",
		});
		if (approved === undefined) return;
		console.log(json(approved));
		return;
	}

	if (action === "deny") {
		const reason = flagValue(argv, "--reason");
		const denied = await call(engine, "POST", `/v1/chains/${id}/deny`, {});
		if (denied === undefined) return;
		console.log(json(denied));
		if (reason !== undefined)
			console.log(`(reason recorded by the operator: ${reason})`);
		return;
	}

	if (action === "resolve") {
		const stepId = positional[1];
		const resolution = positional[2];
		const reason = flagValue(argv, "--reason");
		if (
			stepId === undefined ||
			!["succeeded", "failed", "abort"].includes(resolution ?? "") ||
			reason === undefined ||
			reason.trim() === ""
		) {
			console.error(
				"chain: resolve requires <run-id> <step-id> succeeded|failed|abort --reason <text>",
			);
			process.exitCode = 1;
			return;
		}
		const resolved = await call(
			engine,
			"POST",
			`/v1/chains/${id}/steps/${encodeURIComponent(stepId)}/resolve`,
			{ resolution, reason },
		);
		if (resolved === undefined) return;
		console.log(json(resolved));
		return;
	}

	if (action === "run") {
		const ran = await call(engine, "POST", `/v1/chains/${id}/run`, {});
		if (ran === undefined) return;
		console.log(json(ran));
		return;
	}

	if (action === "cancel") {
		const cancelled = await call(engine, "POST", `/v1/chains/${id}/cancel`, {});
		if (cancelled === undefined) return;
		console.log(json(cancelled));
		return;
	}

	if (action === "verify") {
		const verified = await call(engine, "GET", `/v1/chains/${id}/verify`);
		if (verified === undefined) return;
		console.log(json(verified));
		return;
	}

	console.log(USAGE);
	process.exitCode = 1;
}
