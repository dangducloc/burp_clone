// `bc control` — the operator freeze surface (Phase 3 Stage 1.4).
//
// freeze/thaw/status against the live engine's /v1/control/freeze endpoint,
// authenticated with the runtime credential (the same ADR-27 secret the UI
// holds). There is no MCP tool for any of this: only the operator surface can
// lift a freeze — structurally, an agent cannot.
import { findLiveEngines, pidAlive } from "../../api/mcp_discovery.js";
import { readApiRuntimeState } from "../../api/runtime.js";
import { flagValue } from "../cli.js";

/**
 * @param {string[]} argv
 */
export async function controlCommand(argv) {
	const action = argv[1];
	if (action !== "status" && action !== "freeze" && action !== "thaw") {
		console.error(
			"usage: bc control status|freeze|thaw [--port N] [--level network|global]",
		);
		process.exitCode = 1;
		return;
	}
	const portRaw = flagValue(argv, "--port");
	const port = portRaw === undefined ? undefined : Number(portRaw);
	/** @type {{ engineUrl: string, credential: string } | null} */
	let engine = null;
	if (port !== undefined) {
		const state = readApiRuntimeState(port);
		if (state === null || !pidAlive(state.pid)) {
			console.error(
				`control: engine-not-running: no live engine on port ${port}`,
			);
			process.exitCode = 2;
			return;
		}
		engine = { engineUrl: state.engineUrl, credential: state.credential };
	} else {
		const live = findLiveEngines({});
		if (live.length === 0) {
			console.error(
				"control: no live engine found — start it with `bc serve` (or pass --port)",
			);
			process.exitCode = 2;
			return;
		}
		if (live.length > 1) {
			console.error(
				`control: multiple-engines: ${live.length} live engines; pass --port to pick one`,
			);
			process.exitCode = 2;
			return;
		}
		const only =
			/** @type {import("../../api/mcp_discovery.js").LiveEngine} */ (live[0]);
		engine = { engineUrl: only.engineUrl, credential: only.credential };
	}

	const url = `${engine.engineUrl}/v1/control/freeze`;
	/** @type {Record<string, string>} */
	const headers = { authorization: `Bearer ${engine.credential}` };
	/** @type {RequestInit} */
	const init = { headers };
	if (action === "freeze") {
		const level = flagValue(argv, "--level");
		if (level !== "network" && level !== "global") {
			console.error("control: freeze requires --level network|global");
			process.exitCode = 1;
			return;
		}
		init.method = "POST";
		headers["content-type"] = "application/json";
		init.body = JSON.stringify({ level });
	} else if (action === "thaw") {
		init.method = "DELETE";
	}

	/** @type {Response} */
	let res;
	try {
		res = await fetch(url, init);
	} catch (err) {
		console.error(
			`control: engine unreachable: ${err instanceof Error ? err.message : String(err)}`,
		);
		process.exitCode = 2;
		return;
	}
	const body = await res.text();
	if (!res.ok) {
		console.error(`control: ${res.status} ${body}`);
		process.exitCode = 1;
		return;
	}
	if (body === "") {
		console.log("(no content)");
		return;
	}
	try {
		console.log(JSON.stringify(JSON.parse(body), null, 2));
	} catch {
		console.log(body);
	}
}
