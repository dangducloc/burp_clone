import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		// Runtime logs and scratch files must never become a test suite.
		exclude: ["**/node_modules/**", "**/dist/**", ".tmp/**"],
	},
});
