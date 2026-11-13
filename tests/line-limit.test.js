/**
 * File-size rule (project convention): every non-test source file stays under
 * 400 lines. Tests (`tests/**`, `*.test.*`, `*.spec.*`) and `.css` files are
 * exempt.
 *
 * Files that were already over the limit when the rule landed are grandfathered
 * in GRANDFATHERED with their size at the time. A grandfathered file may shrink
 * past the limit (then its entry is removed) but must never GROW past its
 * recorded value — a ratchet, so the debt can only pay down. New files get no
 * grace at all.
 */
import { readdirSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { describe, expect, it } from "vitest";

const LIMIT = 400;
const ROOTS = ["engine", "agent", "ui/src", "scripts"];
const CODE_EXT = new Set([".js", ".mjs", ".ts", ".tsx", ".jsx", ".sql"]);
const SKIP_DIRS = new Set([
	"node_modules",
	"dist",
	".git",
	".tmp",
	"graphify-out",
]);

/**
 * Grandfathered oversized files: `path -> max lines allowed`. This list only
 * ever shrinks — remove an entry once the file is back under the limit.
 * @type {Record<string, number>}
 */
const GRANDFATHERED = {
	"engine/store/repo.js": 2630,
	"engine/api/rest.js": 2537,
	"engine/proxy/listener.js": 1191,
	"ui/src/tabs/ChatTab.tsx": 969,
	"engine/proxy/h2_bridge.js": 964,
	"engine/chat/manager.js": 782,
	"ui/src/tabs/IntruderTab.tsx": 746,
	"ui/src/tabs/RepeaterTab.tsx": 740,
	"engine/tools/intruder/manager.js": 609,
	"engine/pipeline/sender.js": 590,
	"ui/src/App.tsx": 587,
	"engine/api/mcp_server.js": 537,
	"ui/src/tabs/HistoryTab.tsx": 507,
	"ui/src/lib/types.ts": 489,
	"ui/src/lib/api.ts": 476,
	"agent/providers/index.js": 465,
	"engine/tools/scanner/manager.js": 444,
	"engine/browser/cdp.js": 428,
	"engine/bin/bc.js": 427,
};

/**
 * @param {string} text
 * @returns {number}
 */
function countLines(text) {
	if (text.length === 0) return 0;
	return text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

/**
 * Collects the source files the rule governs (relative, forward-slashed paths).
 * @param {string} dir
 * @param {string[]} out
 */
function collect(dir, out) {
	let entries;
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return;
	}
	for (const entry of entries) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) {
			if (!SKIP_DIRS.has(entry.name)) collect(path, out);
			continue;
		}
		if (!CODE_EXT.has(extname(entry.name))) continue;
		if (/\.(test|spec)\./.test(entry.name)) continue;
		out.push(path.replace(/\\/g, "/"));
	}
}

describe("file size rule (non-test, non-css <= 400 lines)", () => {
	/** @type {string[]} */
	const files = [];
	for (const root of ROOTS) collect(root, files);

	it("scans a non-trivial set of source files", () => {
		expect(files.length).toBeGreaterThan(20);
	});

	it("no new file exceeds the limit, and no grandfathered file grows", () => {
		const offenders = [];
		for (const file of files) {
			const lines = countLines(readFileSync(file, "utf8"));
			const max = GRANDFATHERED[file] ?? LIMIT;
			if (lines > max) offenders.push(`${file}: ${lines} > ${max}`);
		}
		expect(offenders).toEqual([]);
	});

	it("the grandfather list only holds files that are still over the limit", () => {
		const resolved = Object.keys(GRANDFATHERED).filter(
			(file) => countLines(readFileSync(file, "utf8")) <= LIMIT,
		);
		expect(resolved).toEqual([]);
	});
});
