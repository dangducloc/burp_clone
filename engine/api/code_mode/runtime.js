// Parent side of code mode: spawn the sandbox child, mediate every facade
// call, enforce the budgets, assemble the result.
//
// The child holds no engine state; every `bc.<tool>(args)` the script calls
// comes back as a `call` message and is answered by the caller-provided
// `callTool` — which (see ./register.js) asks the real registered tool
// handlers through the mirror server. Budgets are arithmetic here in the
// parent, never in the child: a script cannot talk its way past them.
//
// Budget semantics (ADR-7 spirit — bounded by arithmetic, not attention):
//   - wall clock: the child is killed and the run reported as failed
//   - sends: a send_request call past the cap is refused before it runs, so
//     a refused send costs nothing (mirrors the chat write budget). The run
//     itself continues — the script can branch on the refusal and wind down.
//   - tool calls: same, for loops that only read
//   - tool results: replies share the output byte cap; oversized replies are
//     refused whole and later calls are refused once the cap is exhausted
//   - output/logs: capped by truncation with a `cut` marker, run continues
import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const CHILD_PATH = fileURLToPath(new URL("./child.js", import.meta.url));
/** Any single IPC frame above this kills the run — the pipe is not a data channel. */
const FRAME_LIMIT = 1024 * 1024;

/**
 * Budgets for one run_code call. Per-call arguments can only lower them
 * (register.js takes the min); CLI flags set the caps (`bc mcp
 * --code-timeout-ms …`).
 * @typedef {Object} CodeModeCaps
 * @property {number} timeoutMs wall clock for a run
 * @property {number} maxSends actual network requests per run (0 disables sends)
 * @property {number} maxToolCalls total bc.* calls per run
 * @property {number} maxOutputBytes final result and aggregate tool-result cap
 * @property {number} maxLogBytes console log cap
 */

/** @type {CodeModeCaps} */
export const CODE_MODE_DEFAULTS = {
	timeoutMs: 30_000,
	maxSends: 20,
	maxToolCalls: 500,
	maxOutputBytes: 64 * 1024,
	maxLogBytes: 16 * 1024,
};

/**
 * @typedef {Object} RunScriptOptions
 * @property {string} code
 * @property {number} timeoutMs
 * @property {import("../../pipeline/execution.js").ExecutionContext} execution
 * @property {() => void} [abort]
 * @property {number} maxToolCalls
 * @property {number} maxOutputBytes
 * @property {number} maxLogBytes
 * @property {(name: string, args: Record<string, unknown>) => Promise<{ text: string, isError: boolean }>} callTool
 * @typedef {Object} RunStats
 * @property {number} duration_ms
 * @property {number} tool_calls
 * @property {number} send_calls
 * @property {number} tool_result_bytes facade result text bytes returned to the child
 * @property {boolean} cut
 * @property {string} [cut_reason]
 * @property {boolean} [logs_cut]
 * @property {string} [stderr] child stderr tail, present when it died oddly
 * @typedef {Object} RunResult
 * @property {boolean} ok
 * @property {boolean} [spawn_failed] the child never ran (no audit entry)
 * @property {string} [error]
 * @property {unknown} [value]
 * @property {string[]} logs
 * @property {RunStats} stats
 */

/**
 * Runs the script in a fresh sandbox child and resolves with the outcome.
 * Resolves with `spawn_failed: true` only when the child could not be
 * spawned (no run happened); every other failure is a resolved result the
 * caller can show.
 * @param {RunScriptOptions} opts
 * @returns {Promise<RunResult>}
 */
export async function runScript(opts) {
	const started = Date.now();
	const cwd = mkdtempSync(join(tmpdir(), "bc-code-"));
	const [execPath, childArgs, spawnOpts] = codeModeSpawnSpec(cwd);
	const child = spawn(execPath, childArgs, spawnOpts);

	return await new Promise((resolve) => {
		/** @type {string[]} */
		const logs = [];
		let logBytes = 0;
		let logsCut = false;
		let toolCalls = 0;
		let toolResultBytes = 0;
		/** @type {Set<Promise<unknown>>} */
		const pending = new Set();
		/** @type {string | undefined} */
		let cutReason;
		let stderrTail = "";
		let finished = false;
		let buffer = "";

		/**
		 * Sets the cut marker (stats.cut) without stopping anything: the
		 * script keeps running and can wind down.
		 * @param {string} reason
		 */
		function markCut(reason) {
			cutReason ??= reason;
		}

		/**
		 * Hard stop: kill the child now and finish with an error.
		 * @param {string} error
		 */
		function abort(error) {
			markCut(error);
			finish({ ok: false, error });
		}

		/**
		 * @param {{ ok: boolean, spawn_failed?: boolean, error?: string, value?: unknown }} outcome
		 */
		function finish(outcome) {
			if (finished) return;
			finished = true;
			clearTimeout(timer);
			// Stop accepting new work, abort network already dispatched through
			// the mirror, then wait for its terminal cleanup before returning.
			opts.abort?.();
			let killed = false;
			try {
				child.kill("SIGKILL");
				killed = true;
			} catch {
				// already gone — the exit handler only cleans up now
			}
			// wait for the child's stdio handles to close before resolving: on
			// Windows a still-open pipe after SIGKILL trips a libuv assertion
			// at teardown; 'close' may already have fired (childDone), in which
			// case a short backstop keeps this bounded
			const childDone = child.exitCode !== null || child.signalCode !== null;
			/** @type {Promise<void>} */
			const childClosed =
				killed && !childDone
					? new Promise((r) => {
							const backstop = setTimeout(r, 500);
							child.once("close", () => {
								clearTimeout(backstop);
								r(undefined);
							});
						})
					: Promise.resolve();
			void Promise.allSettled([...pending])
				.then(() => childClosed)
				.then(() => {
					const finalCutReason = cutReason ?? opts.execution.cutReason;
					resolve({
						ok: outcome.ok,
						...(outcome.spawn_failed ? { spawn_failed: true } : {}),
						...(outcome.error !== undefined ? { error: outcome.error } : {}),
						...(outcome.value !== undefined ? { value: outcome.value } : {}),
						logs,
						stats: {
							duration_ms: Date.now() - started,
							tool_calls: toolCalls,
							send_calls: opts.execution.networkRequests,
							tool_result_bytes: toolResultBytes,
							cut: finalCutReason !== undefined || logsCut,
							...(finalCutReason !== undefined
								? { cut_reason: finalCutReason }
								: {}),
							...(logsCut ? { logs_cut: true } : {}),
							...(stderrTail !== "" ? { stderr: stderrTail } : {}),
						},
					});
				});
		}

		// the child's own vm timeout fires at timeoutMs for synchronous
		// spinning; the wall-clock kill is the backstop for async hangs and
		// gets a small grace so the vm error wins that race
		const timer = setTimeout(
			() => abort(`timeout after ${opts.timeoutMs}ms`),
			opts.timeoutMs + 500,
		);

		child.on("error", (err) => {
			// spawn failure — no run happened; the caller surfaces this as a
			// tool error and writes no audit entry
			finish({
				ok: false,
				spawn_failed: true,
				error: `failed to start the sandbox: ${err.message}`,
			});
		});

		child.on("exit", (code, signal) => {
			rmSync(cwd, { recursive: true, force: true });
			if (!finished) {
				abort(
					`sandbox exited unexpectedly (code ${code ?? "null"}, signal ${signal ?? "none"})`,
				);
			}
		});

		child.stderr?.setEncoding("utf8");
		child.stderr?.on("data", (chunk) => {
			// diagnostics only; kept (capped) because a bad spawn flag shows up here
			stderrTail = (stderrTail + chunk).slice(0, 4096);
		});

		child.stdout?.setEncoding("utf8");
		child.stdout?.on("data", (chunk) => {
			buffer += chunk;
			for (;;) {
				const idx = buffer.indexOf("\n");
				if (idx === -1) break;
				const line = buffer.slice(0, idx);
				buffer = buffer.slice(idx + 1);
				if (line.length > FRAME_LIMIT) {
					abort("child wrote an oversized frame");
					return;
				}
				/** @type {any} */
				let msg;
				try {
					msg = JSON.parse(line);
				} catch {
					abort("child wrote a non-JSON frame");
					return;
				}
				handle(msg);
			}
		});

		/**
		 * @param {{ type?: string, id?: number, tool?: string, args?: unknown, text?: string, ok?: boolean, data?: unknown, error?: string, value?: unknown }} msg
		 */
		function handle(msg) {
			if (finished) return;
			if (msg.type === "log" && typeof msg.text === "string") {
				const room = opts.maxLogBytes - logBytes;
				if (room <= 0) {
					logsCut = true;
					return;
				}
				const text =
					msg.text.length > room ? msg.text.slice(0, room) : msg.text;
				logs.push(text);
				logBytes += text.length;
				if (text.length < msg.text.length) logsCut = true;
				return;
			}
			if (msg.type === "call") {
				handleCall(msg);
				return;
			}
			if (msg.type === "done") {
				finish(
					msg.ok === true
						? { ok: true, value: msg.value }
						: { ok: false, error: msg.error ?? "the script failed" },
				);
			}
		}

		/**
		 * @param {{ id?: number, tool?: string, args?: unknown }} msg
		 */
		function handleCall(msg) {
			/**
			 * @param {{ ok: boolean, data?: unknown, error?: string }} r
			 */
			const reply = (r) => write({ type: "ret", id: msg.id, ...r });
			/**
			 * @param {string} error
			 */
			const reject = (error) => {
				reply({ ok: false, error });
			};
			if (typeof msg.id !== "number" || typeof msg.tool !== "string") {
				reject("malformed call");
				return;
			}
			// stats count EXECUTED calls: a refused call costs the budget
			// nothing and is reported only through cut/cut_reason
			if (toolCalls + 1 > opts.maxToolCalls) {
				markCut(`tool-call budget exhausted (${opts.maxToolCalls})`);
				reject(cutReason ?? "tool-call budget exhausted");
				return;
			}
			if (toolResultBytes >= opts.maxOutputBytes) {
				const reason = `tool-result byte budget exhausted (${opts.maxOutputBytes})`;
				markCut(reason);
				reject(reason);
				return;
			}
			toolCalls++;
			/** @type {Record<string, unknown>} */
			const args =
				typeof msg.args === "object" && msg.args !== null
					? /** @type {Record<string, unknown>} */ (msg.args)
					: {};
			const call = opts.callTool(msg.tool, args);
			pending.add(call);
			call
				.then((res) => {
					const resultBytes = Buffer.byteLength(res.text);
					if (toolResultBytes + resultBytes > opts.maxOutputBytes) {
						const reason = `tool-result byte budget exceeded (${toolResultBytes} + ${resultBytes} > ${opts.maxOutputBytes})`;
						markCut(reason);
						reject(`${reason}; result was not returned`);
						return;
					}
					toolResultBytes += resultBytes;
					if (res.isError) {
						reply({ ok: false, error: res.text });
						return;
					}
					try {
						reply({ ok: true, data: JSON.parse(res.text) });
					} catch {
						reply({ ok: true, data: res.text });
					}
				})
				.catch((err) => {
					reply({
						ok: false,
						error: err instanceof Error ? err.message : String(err),
					});
				})
				.finally(() => pending.delete(call));
		}

		/**
		 * @param {unknown} msg
		 */
		function write(msg) {
			if (child.stdin && !child.stdin.destroyed) {
				child.stdin.write(`${JSON.stringify(msg)}\n`);
			}
		}

		write({ type: "start", code: opts.code, timeout_ms: opts.timeoutMs });
	});
}

/**
 * The sandbox runs on the pinned Node with the process-level permission
 * model (no fs, no child processes, no worker threads even if the vm is
 * escaped) and code generation disabled (eval/new Function throw, closing
 * the `(function(){}).constructor` escape). Exported for the containment
 * tests (tests/code-mode-escape.test.js): the flags and the clean env are
 * part of the Stage 1.6 contract, not an implementation detail.
 * @param {string} cwd
 * @returns {[string, string[], import("node:child_process").SpawnOptions]}
 */
export function codeModeSpawnSpec(cwd) {
	/** @type {Record<string, string>} */
	const env = { PATH: process.env.PATH ?? "" };
	if (process.platform === "win32") {
		// Node on Windows cannot start without SystemRoot; no other variable
		// reaches the child, so nothing secret does either
		env.SystemRoot = process.env.SystemRoot ?? "";
		env.TEMP = cwd;
		env.TMP = cwd;
	} else {
		env.HOME = cwd;
	}
	return [
		process.execPath,
		[
			"--permission",
			"--disallow-code-generation-from-strings",
			"--max-old-space-size=256",
			CHILD_PATH,
		],
		{
			cwd,
			env,
			windowsHide: true,
			stdio: ["pipe", "pipe", "pipe"],
		},
	];
}
