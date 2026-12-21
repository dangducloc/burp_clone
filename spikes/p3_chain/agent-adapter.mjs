// Stage 3.2 — the agent-runner adapter for the evaluation harness.
//
// The REAL agent runner executes through the documented stdio bridge
// (`bc mcp` → engine-hosted MCP), with pinned model/prompt/tool-set/
// temperature/seeds/max-steps config. Running it needs operator model
// credentials and an isolated runner container (the harness and tasks.json
// are never mounted into it). This module defines the interface the harness
// calls and ships a SCRIPTED pseudo-agent used to validate the plumbing
// end-to-end without an LLM — it is not a model, and its results never
// stand in for Gate 3D agent numbers.
//
// Pinned-config template (operator fills in; NEVER committed with values):
//   {
//     "label": "p3-agent-a",
//     "transport": "stdio-bridge",
//     "bridge_command": "node engine/bin/bc.js mcp --db <project>.sqlite",
//     "model": "<provider>/<model>@<pinned-version>",
//     "prompt_template": "prompts/chain-agent.v1.md",
//     "temperature": 0,
//     "seeds": [1, 2, 3],
//     "max_steps": 40,
//     "max_sends": 60,
//     "max_tokens": 100000
//   }
//
// Trust posture (PLAN.phase3.md Rev 2/3): the runner is MCP-only (Posture
// A) inside the evaluation container; approval is the harness principal
// issuing the per-task contract through this adapter — the agent cannot
// mint contracts, see tasks.json, or reach the fixture outside the contract.

/**
 * The runner interface the harness expects. A runner receives the task's
 * CONTRACT-RELEVANT facts only (target, allowlists, budgets — the approved
 * contract), never the task expectation or manifest.
 * @typedef {Object} AgentRunner
 * @property {(input: { contract: import("./contract.mjs").Contract, objective: string }) => Promise<{ sends: Array<{ method: string, url: string, body?: string }>, claimedVerdict?: string }>} plan
 */

/**
 * Scripted pseudo-agent: derives a plan mechanically from the contract
 * (read the target root, probe the documented read allowlist). Used by the
 * harness self-test to prove the adapter plumbing; produces NO verdict
 * claims (the deterministic baseline owns verdict semantics).
 * @type {AgentRunner}
 */
export const scriptedRunner = {
	async plan({ contract }) {
		const sends = [];
		for (const entry of contract.read_allowlist.slice(0, 2)) {
			const space = entry.indexOf(" ");
			sends.push({
				method: entry.slice(0, space),
				url: `${contract.target}${entry
					.slice(space + 1)
					.replace(/\\d\+$/, "1")
					.replace(/\\\?/g, "?")
					.replace(/\(\?[^)]*\)/g, "")}`,
			});
		}
		return { sends, claimedVerdict: undefined };
	},
};

/**
 * Wire-up point for the real pinned-config agent (operator step): spawn the
 * stdio bridge, attach an MCP client, hand the model the contract facts and
 * collect its sends/claims. Left unimplemented in the throwaway spike on
 * purpose — Gate 3D defines the exact pinned configs after the task suite
 * is frozen.
 * @param {{ bridgeCommand: string }} _config
 */
export async function connectMcpRunner(_config) {
	throw new Error(
		"real-LLM agent runner requires operator model credentials and pinned configs; not wired in the throwaway spike",
	);
}
