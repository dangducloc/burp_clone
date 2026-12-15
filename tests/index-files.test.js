import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOTS = ["engine"];

/** @param {string} dir @returns {string[]} */
function subDirs(dir) {
	return readdirSync(dir, { withFileTypes: true })
		.filter(
			(e) =>
				e.isDirectory() &&
				e.name !== "node_modules" &&
				e.name !== "dist" &&
				!e.name.startsWith("."),
		)
		.map((e) => join(dir, e.name));
}

/** @param {string} dir @returns {boolean} */
function isModuleDir(dir) {
	const entries = readdirSync(dir, { withFileTypes: true });
	const hasJs = entries.some((e) => e.isFile() && e.name.endsWith(".js"));
	const hasSubDir = entries.some((e) => e.isDirectory());
	return hasJs || hasSubDir;
}

/** @returns {string[]} */
function allModuleDirs() {
	const found = [];
	/** @param {string} dir */
	const walk = (dir) => {
		for (const child of subDirs(dir)) {
			if (isModuleDir(child)) found.push(child);
			walk(child);
		}
	};
	for (const root of ROOTS) {
		found.push(root);
		walk(root);
	}
	return found;
}

describe("module structure rule", () => {
	it("every module directory has an index.js", () => {
		const missing = allModuleDirs().filter(
			(d) => !existsSync(join(d, "index.js")),
		);
		expect(missing).toEqual([]);
	});
});
