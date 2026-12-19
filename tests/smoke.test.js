import { describe, expect, it } from "vitest";

describe("workspace", () => {
	it("is wired", () => {
		expect(true).toBe(true);
	});
});

describe("UI port smoke regression (Stage 0.5)", () => {
	it("start.ps1 pins the vite dev server to the requested port and health-checks it", async () => {
		const { readFileSync } = await import("node:fs");
		const script = readFileSync("start.ps1", "utf8");
		// vite silently moves to 5176/5177 when the port is taken — the
		// ca49231 fix passes --strictPort so the requested port is a contract
		expect(script).toMatch(/--port \$UiPort --strictPort/);
		// and the launcher health-checks the ACTUAL listener instead of
		// trusting the configured port
		expect(script).toMatch(/localhost:\$uiActual/);
		expect(script).toMatch(/Invoke-WebRequest/);
	});
});
