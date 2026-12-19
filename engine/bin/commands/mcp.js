// `bc mcp` — the MCP server command (Phase 3 Stage 0.6).
//
// One command, three outcomes decided by what is actually running:
//   1. a live `bc serve` whose runtime record matches this project db →
//      the command bridges stdio to the engine's /v1/mcp endpoint, so the
//      client gets the engine's full tool set (browser, discovery, sends);
//   2. an explicit --port picks that engine; a port that is not live is an
//      error, never a silent fallback;
//   3. no live match → standalone: the SAME tool list served from the
//      project db, with engine tools answering typed capability-unavailable
//      errors. This process never sends and never approves.
import { runMcpBridge } from "../../api/mcp_bridge.js";
import { selectEngine } from "../../api/mcp_discovery.js";
import { runMcpServer } from "../../api/mcp_server.js";
import { BlobStore } from "../../store/blobs.js";
import { openDb } from "../../store/repo.js";
import { blobDirFor, flagValue } from "../cli.js";

/**
 * The run_code budget caps (docs/code-mode.md). Absent flags keep the
 * defaults in engine/api/code_mode/runtime.js; the values only ever
 * *lower* what a run_code call may request.
 * @param {string[]} argv
 * @returns {Partial<import("../../api/code_mode/runtime.js").CodeModeCaps> | undefined}
 */
function codeModeCaps(argv) {
	/** @type {Record<string, keyof import("../../api/code_mode/runtime.js").CodeModeCaps>} */
	const flags = {
		"--code-timeout-ms": "timeoutMs",
		"--code-max-sends": "maxSends",
		"--code-max-tool-calls": "maxToolCalls",
		"--code-max-output-bytes": "maxOutputBytes",
		"--code-max-log-bytes": "maxLogBytes",
	};
	/** @type {Partial<import("../../api/code_mode/runtime.js").CodeModeCaps>} */
	const caps = {};
	for (const [flag, key] of Object.entries(flags)) {
		const raw = flagValue(argv, flag);
		if (raw === undefined) continue;
		const value = Number(raw);
		if (Number.isFinite(value) && value >= 0) caps[key] = value;
	}
	return Object.keys(caps).length === 0 ? undefined : caps;
}

/**
 * @param {string[]} argv
 */
export async function mcpCommand(argv) {
	const dbPath = flagValue(argv, "--db") ?? "data/proxy.sqlite";
	const portRaw = flagValue(argv, "--port");
	const port = portRaw === undefined ? undefined : Number(portRaw);
	if (port !== undefined && (!Number.isInteger(port) || port <= 0)) {
		console.error("mcp: --port must be a positive integer");
		process.exitCode = 2;
		return;
	}
	/** @type {import("../../api/mcp_discovery.js").EngineSelection} */
	let selection;
	try {
		selection = selectEngine({
			dbPath,
			...(port !== undefined ? { port } : {}),
		});
	} catch (err) {
		// multiple-engines / engine-not-running / project-mismatch: the
		// operator asked for a specific topology, so say why and stop (exit 2)
		console.error(`mcp: ${err instanceof Error ? err.message : String(err)}`);
		process.exitCode = 2;
		return;
	}
	if (selection.kind === "bridge") {
		await runMcpBridge({
			engineUrl: /** @type {string} */ (selection.engineUrl),
			credential: /** @type {string} */ (selection.credential),
			...(selection.port === undefined ? {} : { runtimePort: selection.port }),
		});
		return;
	}
	// standalone: local reads from the project db; the engine tools answer
	// typed capability-unavailable (this process never sends)
	await runMcpServer({
		db: openDb(dbPath),
		blobStore: new BlobStore(blobDirFor(dbPath)),
		codeMode: codeModeCaps(argv),
		standalone: true,
	});
}
