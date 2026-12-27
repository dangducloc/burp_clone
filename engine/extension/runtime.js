// Parent side of extension invocation (Phase 4.1 Stage 4.1.3): run the
// extension's entry file inside the code-mode sandbox child and mediate
// every facade call through the manifest.
//
// The sandbox machinery is shared with `run_code` (the same child protocol,
// the same process-level containment — engine/api/code_mode/runtime.js);
// the extension adds two authority layers on top:
//
//   1. the manifest tool allowlist: a facade call for a tool the manifest
//      does not declare is refused BEFORE dispatch (I-37), and
//   2. the network class: a `read`-class extension may only cause safe
//      methods (GET/HEAD/OPTIONS) — send-class facade calls are inspected
//      and refused pre-dispatch. `write`/`probe`-class extensions do not
//      invoke at all in Phase 4.1: contract-gated invocation arrives with
//      the chain-integrated extension step (I-38; refused with a typed
//      error naming the prerequisite).
//
// Every executed facade call still runs the real tool through the mirror,
// so the shared sender, the scope block, the freeze, flow recording, and
// the audit trail apply exactly as for a direct tool call.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runScript } from "../api/code_mode/runtime.js";
import {
	createExecutionContext,
	runWithExecutionContext,
} from "../pipeline/execution.js";
import { validateExtensionManifest } from "./manifest.js";

/** The entry file never exceeds this — extensions are helpers, not apps. */
const ENTRY_MAX_BYTES = 256 * 1024;

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** Facade tools that can send traffic beyond one safe-method request. */
const SEND_BEYOND_READ = new Set([
	"record_retest",
	"run_authz_matrix",
	"run_chain",
]);

/**
 * @typedef {Object} RunExtensionResult
 * @property {boolean} ok
 * @property {boolean} [spawn_failed]
 * @property {string} [error]
 * @property {unknown} [value]
 * @property {string[]} logs
 * @property {Record<string, unknown>} stats
 */

/**
 * Runs one installed extension. Throws typed refusal Errors BEFORE any
 * child is spawned or any socket opens; runtime failures resolve in the
 * result like code mode does.
 * @param {{
 *   row: import("./registry.js").ExtensionRow,
 *   extensionArgs: Record<string, unknown>,
 *   wallClockMs?: number,
 *   maxLogBytes?: number,
 *   callTool: (name: string, args: Record<string, unknown>) => Promise<{ text: string, isError: boolean }>,
 * }} input
 * @returns {Promise<RunExtensionResult>}
 */
export async function runExtension(input) {
	const row = input.row;
	const parsed = validateExtensionManifest(JSON.parse(row.manifest_json));
	if (!parsed.ok) {
		throw new Error(
			`extension-invoke-refused: stored manifest invalid — ${parsed.errors.join("; ")}`,
		);
	}
	const manifest = parsed.manifest;
	if (manifest.capabilities.network_class !== "read") {
		throw new Error(
			`extension-network-class-unavailable: ${manifest.capabilities.network_class}-class extensions run only as contract-gated chain steps (planned) — Phase 4.1 invokes read-class extensions only`,
		);
	}
	const entryPath = join(row.bundle_dir, manifest.entry);
	/** @type {Buffer} */
	let entry;
	try {
		entry = readFileSync(entryPath);
	} catch {
		throw new Error(
			`extension-invoke-refused: entry file missing from the managed bundle (${manifest.entry})`,
		);
	}
	if (entry.length > ENTRY_MAX_BYTES) {
		throw new Error(
			`extension-invoke-refused: entry file exceeds ${ENTRY_MAX_BYTES} bytes`,
		);
	}
	// per-call wall clock can only lower the manifest budget (I-37)
	const timeoutMs = Math.min(
		manifest.budgets.wall_clock_ms,
		input.wallClockMs ?? manifest.budgets.wall_clock_ms,
	);
	const execution = createExecutionContext({
		actor: "agent",
		source: `extension:${row.id}@${row.version}`,
		maxRequests: manifest.budgets.max_sends,
	});
	const declaredTools = new Set(manifest.capabilities.tools);
	// the startup arguments travel as a frozen JSON global ahead of the entry
	// code — JSON.stringify output is a valid object literal in this realm
	const code = `const bcArgs = Object.freeze(${JSON.stringify(input.extensionArgs)});\n${entry.toString("utf8")}`;
	return await runScript({
		code,
		timeoutMs,
		execution,
		maxToolCalls: manifest.budgets.max_tool_calls,
		maxOutputBytes: manifest.budgets.max_output_bytes,
		maxLogBytes: input.maxLogBytes ?? 16 * 1024,
		callTool: async (name, args) => {
			if (!declaredTools.has(name)) {
				return {
					text: `not-in-manifest: "${name}" is not in ${row.id}@${row.version}'s declared tools`,
					isError: true,
				};
			}
			if (SEND_BEYOND_READ.has(name)) {
				return {
					text: `extension-read-class: "${name}" sends beyond the read class`,
					isError: true,
				};
			}
			if (name === "send_request") {
				const refusal = readClassSendRefusal(args);
				if (refusal !== null) return { text: refusal, isError: true };
			}
			// the ambient execution context charges every send the extension
			// causes to ITS budget (manifest max_sends), never a forged one —
			// script arguments cannot carry or replace this object
			return await runWithExecutionContext(execution, () =>
				input.callTool(name, args),
			);
		},
	});
}

/**
 * Inspects a send_request facade call's request bytes: a read-class
 * extension may only cause safe methods. The refusal happens before the
 * call reaches the mirror — no socket, no budget charge.
 * @param {Record<string, unknown>} args
 * @returns {string | null} the refusal text, or null when allowed
 */
export function readClassSendRefusal(args) {
	const requestB64 =
		typeof args.request_b64 === "string" ? args.request_b64 : "";
	/** @type {string} */
	let head = "";
	try {
		head = Buffer.from(requestB64, "base64").toString("latin1");
	} catch {
		return "extension-read-class: undecodable request bytes";
	}
	const requestLine = /^([A-Za-z]+)\s/.exec(head);
	const method = requestLine?.[1] ?? "";
	if (method === "" || !SAFE_METHODS.has(method.toUpperCase())) {
		return `extension-read-class: method "${method || "(none)"}" is not a safe method — a read-class extension may only send GET/HEAD/OPTIONS`;
	}
	return null;
}
