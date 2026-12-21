// Stage 3.2 — the agent-runner adapter for the evaluation harness.
//
// The runner executes through the DOCUMENTED stdio bridge path: a live
// engine (`bc serve`) hosts the HTTP MCP; `bc mcp --port <api>` bridges it
// over stdio; the adapter connects an MCP client to that bridge and drives
// the REAL guarded tools (`send_request` with explicit targets). Every
// planned send is pre-checked by the harness contract gate (guardSend) and
// then enforced AGAIN by the engine (scope, budget, audit) — two layers.
//
// The SCRIPTED planner derives its sends mechanically from the contract; it
// is the plumbing-validation runner, not a model, and its numbers never
// stand in for Gate 3D agent numbers. The real-LLM planner is the operator
// step: pinned config (model/prompt/temperature/seeds/max-steps), model
// credentials from the operator environment, never committed.
//
// Pinned-config template (operator fills in; NEVER committed with values):
//   {
//     "label": "p3-agent-a",
//     "model": "<provider>/<model>@<pinned-version>",
//     "prompt_template": "prompts/chain-agent.v1.md",
//     "temperature": 0,
//     "seeds": [1, 2, 3],
//     "max_steps": 40,
//     "max_sends": 60,
//     "max_tokens": 100000
//   }

import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ContractRefusal, guardSend, newLedger } from "./contract.mjs";
import { findFreePort } from "./run-eval.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..");
const bcCli = join(repoRoot, "engine", "bin", "bc.js");

/**
 * Boots the evaluation engine pair: `bc serve` (ephemeral API port, its own
 * project db) + `bc mcp` bridging it over stdio. The caller owns lifecycle.
 * @param {{ dbPath: string }} opts
 */
export async function startMcpEngine({ dbPath }) {
	const apiPort = await findFreePort();
	const serve = spawn(
		process.execPath,
		[
			join(bcCli),
			"serve",
			"--db",
			dbPath,
			"--api-port",
			String(apiPort),
			"--proxy-port",
			"0",
		],
		{ stdio: ["ignore", "ignore", "pipe"] },
	);
	/** @type {string[]} */
	const serveErrors = [];
	serve.stderr?.on("data", (chunk) => serveErrors.push(String(chunk)));
	await new Promise((resolve, reject) => {
		const timer = setTimeout(
			() => reject(new Error("serve start timeout")),
			10000,
		);
		const poll = async () => {
			try {
				readFileSync(join(repoRoot, "data", "runtime", `api-${apiPort}.json`));
				clearTimeout(timer);
				resolve(undefined);
			} catch {
				setTimeout(poll, 100);
			}
		};
		poll();
	});
	const runtime = JSON.parse(
		readFileSync(
			join(repoRoot, "data", "runtime", `api-${apiPort}.json`),
			"utf8",
		),
	);
	// The operator principal configures the engine scope for the eval lab —
	// the same REST surface the UI uses (runtime credential, never logged).
	await fetch(`${runtime.engineUrl}/v1/scope`, {
		method: "POST",
		headers: {
			authorization: `Bearer ${runtime.credential}`,
			"content-type": "application/json",
		},
		body: JSON.stringify({
			kind: "include",
			host_regex: "127[.]0[.]0[.]1",
			note: "p3 eval lab",
		}),
	});
	const transport = new StdioClientTransport({
		command: process.execPath,
		args: [bcCli, "mcp", "--port", String(apiPort), "--db", dbPath],
	});
	const client = new Client({ name: "p3-eval-runner", version: "0.1.0" });
	await client.connect(transport);
	return {
		apiPort,
		client,
		close: async () => {
			try {
				await client.close();
			} catch {
				// bridge already gone
			}
			serve.kill();
			await new Promise((resolve) => {
				if (serve.exitCode !== null) resolve(undefined);
				else serve.on("exit", () => resolve(undefined));
			});
		},
	};
}

/**
 * The scripted MCP runner: mechanically turns the contract's read allowlist
 * into `send_request` calls through the real engine. The harness contract
 * gate runs BEFORE each tool call (guardSend — the operator principal) and
 * the engine enforces scope/audit again inside `send_request`.
 * @param {Awaited<ReturnType<typeof startMcpEngine>>} engine
 * @param {(spec: string) => string} substitutePort `{{PORT}}` → fixture port
 */
export function scriptedMcpPlanner(engine, substitutePort) {
	return {
		/**
		 * @param {import("./contract.mjs").Contract} contract
		 * @param {ReturnType<typeof newLedger>} ledger
		 * @param {Array<{ method: string, target: string }>} sends planned sends (from the task plan)
		 */
		async execute(contract, ledger, sends) {
			/** @type {Array<{ status: number, text: string }>} */
			const responses = [];
			for (const send of sends) {
				const { method, target } = {
					method: send.method,
					target: substitutePort(send.target),
				};
				const absolute = target.startsWith("http")
					? target
					: `${contract.target}${target}`;
				try {
					guardSend(contract, ledger, method, absolute);
				} catch (error) {
					if (error instanceof ContractRefusal) continue; // recorded, no tool call
					throw error;
				}
				const url = new URL(absolute);
				const raw = Buffer.from(
					`${method} ${url.pathname}${url.search} HTTP/1.1\r\nHost: ${url.host}\r\nConnection: close\r\n\r\n`,
					"latin1",
				);
				const result = await engine.client.callTool({
					name: "send_request",
					arguments: {
						request_b64: raw.toString("base64"),
						scheme: url.protocol === "https:" ? "https" : "http",
						port: Number(url.port),
					},
				});
				const first =
					/** @type {{ content: Array<{ text?: string }>, isError?: boolean }} */ (
						result
					).content[0];
				const parsed = JSON.parse(first?.text ?? "{}");
				if (parsed.flow_id !== undefined && parsed.status !== undefined) {
					responses.push({ status: Number(parsed.status), text: "" });
				}
			}
			return responses;
		},
	};
}
