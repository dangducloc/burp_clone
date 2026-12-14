// The stdio transport must shut down cleanly when the client goes away.
//
// A client that closes the pipe (or a supervisor that stops the server)
// must not leave the process hanging: Node reports a pending top-level
// await as an "unsettled top-level await" warning and exits with code 13.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// Starting a fresh Node process while the whole suite runs in parallel can
// take several seconds on a busy machine. Keep each wait bounded so a real
// lifecycle regression fails with a useful message instead of a generic
// Vitest timeout, while leaving enough headroom for loaded CI workers.
const TEST_TIMEOUT_MS = 30_000;
const HANDSHAKE_TIMEOUT_MS = 15_000;
const EXIT_TIMEOUT_MS = 10_000;
const CLEANUP_TIMEOUT_MS = 2_000;

/** @type {string[]} */
const dirs = [];
/** @type {import("node:child_process").ChildProcess[]} */
const children = [];

/**
 * Stop a child that outlived its test. Waiting for the exit before removing
 * the temporary directory matters on Windows: the SQLite file is still open
 * until the process is gone.
 * @param {import("node:child_process").ChildProcess} child
 */
async function stopChild(child) {
	if (child.exitCode !== null || child.signalCode !== null) return;
	await new Promise((resolve) => {
		const timer = setTimeout(resolve, CLEANUP_TIMEOUT_MS);
		child.once("exit", () => {
			clearTimeout(timer);
			resolve(undefined);
		});
		try {
			child.kill();
		} catch {
			clearTimeout(timer);
			resolve(undefined);
		}
	});
}

afterEach(async () => {
	await Promise.all(children.splice(0).map((child) => stopChild(child)));
	for (const dir of dirs.splice(0)) {
		rmSync(dir, {
			recursive: true,
			force: true,
			maxRetries: 5,
			retryDelay: 50,
		});
	}
});

/**
 * Wait for the initialize response rather than the first stdout byte. MCP
 * stdio messages are newline-delimited JSON, so a complete response can be
 * inspected without making assumptions about pipe chunk boundaries.
 * @param {import("node:child_process").ChildProcess} child
 * @param {() => string} stderr
 * @returns {Promise<void>}
 */
function waitForInitializeResponse(child, stderr) {
	const stdout = child.stdout;
	if (!stdout)
		return Promise.reject(new Error("MCP stdout pipe was not created"));
	return new Promise((resolve, reject) => {
		let buffered = "";
		/** @type {NodeJS.Timeout} */
		let timer;

		/** @param {Error | undefined} error */
		const finish = (error) => {
			clearTimeout(timer);
			stdout.off("data", onData);
			child.off("error", onError);
			child.off("exit", onExit);
			if (error) reject(error);
			else resolve(undefined);
		};

		/** @param {Buffer} chunk */
		const onData = (chunk) => {
			buffered += chunk.toString("utf8");
			const lines = buffered.split(/\r?\n/);
			buffered = lines.pop() ?? "";
			for (const line of lines) {
				try {
					const message = JSON.parse(line);
					if (message.id === 1) {
						finish(undefined);
						return;
					}
				} catch {
					// Ignore non-JSON output; the response may arrive later.
				}
			}
		};
		/** @param {Error} error */
		const onError = (error) => finish(error);
		/** @param {number | null} code @param {NodeJS.Signals | null} signal */
		const onExit = (code, signal) =>
			finish(
				new Error(
					`MCP server exited before initialize response (code ${code}, signal ${signal}). ${stderr().trim()}`,
				),
			);

		timer = setTimeout(
			() =>
				finish(
					new Error(
						`Timed out waiting for MCP initialize response. ${stderr().trim()}`,
					),
				),
			HANDSHAKE_TIMEOUT_MS,
		);
		stdout.on("data", onData);
		child.once("error", onError);
		child.once("exit", onExit);
	});
}

/**
 * @param {import("node:child_process").ChildProcess} child
 * @param {() => string} stderr
 * @returns {Promise<{ code: number | null, signal: NodeJS.Signals | null }>}
 */
function waitForExit(child, stderr) {
	if (child.exitCode !== null || child.signalCode !== null) {
		return Promise.resolve({
			code: child.exitCode,
			signal: child.signalCode,
		});
	}
	return new Promise((resolve, reject) => {
		/** @type {NodeJS.Timeout} */
		let timer;
		/** @param {number | null} code @param {NodeJS.Signals | null} signal */
		const onExit = (code, signal) => {
			clearTimeout(timer);
			child.off("error", onError);
			resolve({ code, signal });
		};
		/** @param {Error} error */
		const onError = (error) => {
			clearTimeout(timer);
			child.off("exit", onExit);
			reject(error);
		};

		timer = setTimeout(() => {
			child.off("exit", onExit);
			child.off("error", onError);
			reject(
				new Error(
					`Timed out waiting for MCP server to exit. ${stderr().trim()}`,
				),
			);
		}, EXIT_TIMEOUT_MS);
		child.once("exit", onExit);
		child.once("error", onError);
	});
}

describe("the MCP stdio server", () => {
	it("exits cleanly when the client closes stdin", {
		timeout: TEST_TIMEOUT_MS,
	}, async () => {
		const dir = mkdtempSync(join(tmpdir(), "bc-mcp-stdio-"));
		dirs.push(dir);
		const child = spawn(
			process.execPath,
			[
				join(import.meta.dirname, "..", "engine", "bin", "bc.js"),
				"mcp",
				"--db",
				join(dir, "proxy.sqlite"),
			],
			{ stdio: ["pipe", "pipe", "pipe"] },
		);
		children.push(child);

		let stderr = "";
		child.stderr.on("data", (chunk) => {
			stderr += String(chunk);
		});
		/** @type {Error | undefined} */
		let stdinError;
		child.stdin.on("error", (error) => {
			stdinError = error;
		});

		const initializePromise = waitForInitializeResponse(child, () => stderr);
		child.stdin.write(
			`${JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "initialize",
				params: {
					protocolVersion: "2025-06-18",
					capabilities: {},
					clientInfo: { name: "test", version: "0.0.0" },
				},
			})}\n`,
		);
		await initializePromise;
		const exitPromise = waitForExit(child, () => stderr);
		child.stdin.end();
		const exit = await exitPromise;

		expect(stdinError).toBeUndefined();
		expect(stderr).not.toContain("unsettled top-level await");
		expect(exit.code).toBe(0);
	});
});
