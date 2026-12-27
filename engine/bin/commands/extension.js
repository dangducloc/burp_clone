// `bc extension` - the operator extension-registry surface (Phase 4.1.1).
//
// list/install/enable/disable/remove against the live engine's
// /v1/extensions endpoints, authenticated with the runtime credential (the
// same ADR-27 secret the UI holds). There is no MCP tool for any of this:
// only the operator surface can mutate the registry - structurally, an
// agent cannot (PLAN.phase4.md I-35).
import { existsSync, statSync } from "node:fs";
import { findLiveEngines, pidAlive } from "../../api/mcp_discovery.js";
import { readApiRuntimeState } from "../../api/runtime.js";
import { flagValue } from "../cli.js";

const USAGE = `usage: bc extension list|install|enable|disable|remove
  list [--port N]                    installed extensions (metadata only)
  install <bundle-dir> [--port N]    install a signed bundle directory
      [--allow-unsigned]             accept an audited unsigned-dev install
      [--note text]                  free-text note stored on the row
  enable <id> [--port N]             enable (re-verifies the bundle hash)
  disable <id> [--port N]            disable
  remove <id> [--port N]             remove the row and its managed bundle`;

/** @param {string[]} argv */
export async function extensionCommand(argv) {
	const action = argv[1];
	if (
		action !== "list" &&
		action !== "install" &&
		action !== "enable" &&
		action !== "disable" &&
		action !== "remove"
	) {
		console.error(USAGE);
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
				`extension: engine-not-running: no live engine on port ${port}`,
			);
			process.exitCode = 2;
			return;
		}
		engine = { engineUrl: state.engineUrl, credential: state.credential };
	} else {
		const live = findLiveEngines({});
		if (live.length === 0) {
			console.error(
				"extension: no live engine found - start it with `bc serve` (or pass --port)",
			);
			process.exitCode = 2;
			return;
		}
		if (live.length > 1) {
			console.error(
				`extension: multiple-engines: ${live.length} live engines; pass --port to pick one`,
			);
			process.exitCode = 2;
			return;
		}
		const only =
			/** @type {import("../../api/mcp_discovery.js").LiveEngine} */ (live[0]);
		engine = { engineUrl: only.engineUrl, credential: only.credential };
	}

	const base = `${engine.engineUrl}/v1/extensions`;
	/** @type {Record<string, string>} */
	const headers = { authorization: `Bearer ${engine.credential}` };
	/** @type {RequestInit} */
	const init = { headers };
	/** @type {string} */
	let url = base;
	if (action === "list") {
		// GET
	} else if (action === "install") {
		const bundlePath = argv[2];
		if (bundlePath === undefined || !existsSync(bundlePath)) {
			console.error("extension: install requires an existing bundle directory");
			process.exitCode = 1;
			return;
		}
		if (!statSync(bundlePath).isDirectory()) {
			console.error(
				`extension: not-a-bundle-dir: ${bundlePath} is not a directory`,
			);
			process.exitCode = 1;
			return;
		}
		init.method = "POST";
		headers["content-type"] = "application/json";
		url = `${base}/install`;
		init.body = JSON.stringify({
			bundle_path: bundlePath,
			allow_unsigned: argv.includes("--allow-unsigned"),
			...(flagValue(argv, "--note") === undefined
				? {}
				: { note: flagValue(argv, "--note") }),
		});
	} else {
		const id = argv[2];
		if (id === undefined) {
			console.error(`extension: ${action} requires an extension id`);
			process.exitCode = 1;
			return;
		}
		if (action === "remove") {
			init.method = "DELETE";
			url = `${base}/${encodeURIComponent(id)}`;
		} else {
			init.method = "POST";
			url = `${base}/${encodeURIComponent(id)}/${action}`;
		}
	}

	/** @type {Response} */
	let res;
	try {
		res = await fetch(url, init);
	} catch (err) {
		console.error(
			`extension: engine unreachable: ${err instanceof Error ? err.message : String(err)}`,
		);
		process.exitCode = 2;
		return;
	}
	const body = await res.text();
	if (!res.ok) {
		console.error(`extension: ${res.status} ${body}`);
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
