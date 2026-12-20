// CI secret scan over the shareable surfaces (Phase 3 Stage 1.2).
//
// Scans docs/**/*.md and the README for HIGH-SIGNAL secret shapes — the
// shapes a leak would be judged by: long bearer/basic values, provider key
// prefixes (sk-/ghp_/AKIA/xox), and long password/token assignments. The
// scan is deliberately conservative: placeholder lines (example, your-, <…,
// xxxx) are skipped so documentation examples do not fail the build.
//
// Run: node scripts/secret-scan.mjs   (pnpm scan:secrets)
// Exit 0 = clean, 1 = findings (file:line printed).

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = process.cwd();

/** @type {Array<{ name: string, re: RegExp }>} */
const SHAPES = [
	{
		name: "bearer-token",
		re: /\b(?:Bearer|Basic)\s+[A-Za-z0-9\-._~+/]{32,}={0,2}\b/g,
	},
	{
		name: "provider-key",
		re: /\b(?:sk-[A-Za-z0-9\-_]{24,}|gh[pousr]_[A-Za-z0-9]{36,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{20,})/g,
	},
	{
		name: "secret-assignment",
		re: /\b(?:password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token)\s*[:=]\s*["']?[A-Za-z0-9\-._+/]{24,}["']?/gi,
	},
];

/** Lines carrying an obvious placeholder are documentation, not leakage. */
const PLACEHOLDER =
	/example|placeholder|your[-_]|<[^>]+>|xxxx|…|\{\{|%\(|CHANGEME|redacted/i;

/**
 * @param {string} dir
 * @param {string[]} out
 * @returns {string[]}
 */
function collectMarkdown(dir, out) {
	let entries;
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return out;
	}
	for (const entry of entries) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) {
			if (entry.name !== "node_modules") collectMarkdown(path, out);
		} else if (entry.name.endsWith(".md")) {
			out.push(path);
		}
	}
	return out;
}

/** @type {string[]} */
const files = [join(ROOT, "README.md")];
collectMarkdown(join(ROOT, "docs"), files);

/** @type {string[]} */
const findings = [];
for (const file of files) {
	let stat;
	try {
		stat = statSync(file);
	} catch {
		continue; // README may be absent in a stripped tree
	}
	if (!stat.isFile()) continue;
	const lines = readFileSync(file, "utf8").split(/\r?\n/);
	for (const [index, line] of lines.entries()) {
		if (PLACEHOLDER.test(line)) continue;
		for (const shape of SHAPES) {
			shape.re.lastIndex = 0;
			const match = shape.re.exec(line);
			if (match !== null) {
				findings.push(
					`${relative(ROOT, file)}:${index + 1}: ${shape.name} — ${match[0].slice(0, 24)}…`,
				);
			}
		}
	}
}

if (findings.length > 0) {
	console.error(`secret scan: ${findings.length} finding(s):\n`);
	for (const finding of findings) console.error(`  ${finding}`);
	console.error(
		"\nIf these are real secrets: rotate them and remove them from the tree.\n" +
			"If they are examples: mark the line with 'example' or use <placeholders>.",
	);
	process.exit(1);
}
console.log(`secret scan: clean (${files.length} file(s) scanned)`);
