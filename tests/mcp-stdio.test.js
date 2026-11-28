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

/** @type {string[]} */
const dirs = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("the MCP stdio server", () => {
	it("exits cleanly when the client closes stdin", async () => {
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

		let stderr = "";
		child.stderr.on("data", (chunk) => {
			stderr += String(chunk);
		});

		// wait for the server to answer the handshake, then hang up
		await new Promise((resolve) => {
			child.stdout.once("data", () => resolve(undefined));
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
		});
		child.stdin.end();

		const code = await new Promise((resolve) => {
			child.on("exit", (value) => resolve(value));
		});
		expect(stderr).not.toContain("unsettled top-level await");
		expect(code).toBe(0);
	});
});
