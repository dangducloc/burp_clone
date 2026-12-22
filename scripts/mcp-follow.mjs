// mcp-follow.mjs — stdio MCP entry that follows the engine `start.ps1`
// started. start.ps1 records the attached engine (pid, api port, project db)
// in data/runtime/current.json on every run; this wrapper execs `bc mcp`
// against that exact engine, so a client's burpclone MCP always bridges to
// the running stack — default db or a -Db pentest project alike.
//
// Failure is loud, never a silent standalone fallback: no pointer, or a dead
// recorded engine, prints the fix and exits 2.
//
// OpenCode (opencode.jsonc):
//   "burpclone": { "type": "local", "command": ["node", "scripts/mcp-follow.mjs"],
//                  "cwd": "<repo>" }
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Resolve from this file, not the caller's cwd: an MCP client may launch the
// wrapper from any directory. The child runs at the repo root so `bc mcp`
// resolves data/runtime and the project db the same way start.ps1 does.
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pointerPath = join(root, "data", "runtime", "current.json");
if (!existsSync(pointerPath)) {
	console.error(
		"mcp-follow: no data/runtime/current.json - run start.ps1 (or pnpm start) first",
	);
	process.exit(2);
}

/** @type {{ pid?: number, apiPort?: number, dbPath?: string }} */
let pointer;
try {
	// strip a BOM - Windows PowerShell 5.1 writes utf8 with one
	const raw = readFileSync(pointerPath, "utf8").replace(/^\uFEFF/, "");
	pointer = JSON.parse(raw);
} catch {
	console.error(`mcp-follow: corrupt ${pointerPath} - re-run start.ps1`);
	process.exit(2);
}
const { pid, apiPort, dbPath } = pointer;
if (
	typeof pid !== "number" ||
	typeof apiPort !== "number" ||
	typeof dbPath !== "string"
) {
	console.error(`mcp-follow: incomplete ${pointerPath} - re-run start.ps1`);
	process.exit(2);
}

// `signal 0` probes liveness; EPERM still means alive (bc mcp's own
// pidAlive semantics - the process exists, just not ours).
function pidAlive(/** @type {number} */ value) {
	try {
		process.kill(value, 0);
		return true;
	} catch (err) {
		return /** @type {NodeJS.ErrnoException} */ (err).code === "EPERM";
	}
}
if (!pidAlive(pid)) {
	console.error(
		`mcp-follow: the recorded engine (pid ${pid}, port ${apiPort}) is not running - re-run start.ps1`,
	);
	process.exit(2);
}

const child = spawn(
	process.execPath,
	["engine/bin/bc.js", "mcp", "--db", dbPath, "--port", String(apiPort)],
	{ stdio: "inherit", cwd: root },
);
child.on("error", (err) => {
	console.error(`mcp-follow: cannot spawn bc mcp: ${err.message}`);
	process.exit(2);
});
child.on("exit", (code) => {
	process.exitCode = code ?? 0;
});
