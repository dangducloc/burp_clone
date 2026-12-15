// Portable bundle builder (post-MVP backlog: packaging).
//
// Node SEA cannot ship this app: `better-sqlite3` and `re2` are native
// addons, and a SEA blob has no module resolution from disk — the "single
// file" would still need sidecar `.node` files, and the JS would have to be
// bundled by a dependency the repo does not carry (see ADR-15). So the
// deliverable is the next best thing: one self-contained *directory* that
// runs on a machine with no Node, no pnpm and no source tree.
//
//   node scripts/package.mjs                    # build + zip + verify
//   node scripts/package.mjs --skip-build       # reuse ui/dist
//   node scripts/package.mjs --no-zip           # folder only
//   node scripts/package.mjs --skip-verify      # do not boot the bundle
//
// What lands in dist/burpclone-<version>-<platform>/:
//   node.exe            this machine's Node (runtime, no install needed)
//   engine/              the app sources (plain JS ESM — nothing to compile)
//   ui/dist             the built UI, served by the engine (--ui-dir)
//   node_modules        production dependency closure, symlinks materialized
//   burpclone.cmd/.sh   launchers
//
// Two platform notes: the bundle is platform-specific (Node binary + native
// addons), and `re2` is compiled locally on install — its build directory is
// copied from this machine's install, which is exactly the ABI the bundle's
// Node has. `better-sqlite3` ships prebuilds, so it needs no such fix-up.

import { execFileSync, execSync } from "node:child_process";
import {
	cpSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { verifyBundle } from "./package-verify.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const args = process.argv.slice(2);
/** @param {string} name @returns {boolean} */
const flag = (name) => args.includes(name);

const version = JSON.parse(
	readFileSync(join(ROOT, "package.json"), "utf8"),
).version;
const platform = `${process.platform}-${process.arch}`;
const bundleName = `burpclone-${version}-${platform}`;
const distDir = join(ROOT, "dist");
const bundleDir = join(distDir, bundleName);
// The staging directory must sit on the same drive as the repo: `pnpm deploy
// --legacy` joins the target path onto the package directory instead of
// resolving it, so an absolute target from another drive lands in the wrong
// place (verified the hard way). `.tmp/` is git-ignored scratch.
const stagingDir = join(ROOT, ".tmp", "package-staging");

/** @param {string} message */
function step(message) {
	console.log(`\n== ${message}`);
}

/** @param {string} command @param {string[]} argv @param {string} cwd */
function run(command, argv, cwd) {
	console.log(`$ ${command} ${argv.join(" ")}`);
	execFileSync(command, argv, { cwd, stdio: "inherit" });
}

/** @param {string} value @returns {string} */
const quote = (value) =>
	/[\s"]/.test(value) ? `"${value.replaceAll('"', '\\"')}"` : value;

/**
 * pnpm is a `.cmd` shim on Windows and Node refuses to spawn those without a
 * shell (the CVE-2024-27980 hardening). Quoting the arguments here keeps
 * paths with spaces working — a Windows profile directory usually has one.
 * @param {string[]} argv @param {string} cwd
 */
function pnpm(argv, cwd) {
	const line = ["pnpm", ...argv].map(quote).join(" ");
	console.log(`$ ${line}`);
	execSync(line, { cwd, stdio: "inherit", shell: true });
}

/** @param {string} path @returns {number} bytes */
function dirSize(path) {
	let total = 0;
	for (const entry of readdirSync(path, { withFileTypes: true })) {
		const full = join(path, entry.name);
		if (entry.isDirectory()) total += dirSize(full);
		else if (entry.isFile()) total += statSync(full).size;
	}
	return total;
}

/** @param {number} bytes @returns {string} */
const mb = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

/**
 * The installed `re2` package. The hoisted linker puts it directly under
 * node_modules; the fallback covers an isolated layout, so the script keeps
 * working if the linker setting is ever dropped.
 * @param {string} nodeModulesDir
 * @returns {string | null}
 */
function findRe2(nodeModulesDir) {
	const direct = join(nodeModulesDir, "re2");
	if (existsSync(join(direct, "package.json"))) return direct;
	const pnpmDir = join(nodeModulesDir, ".pnpm");
	if (!existsSync(pnpmDir)) return null;
	const entry = readdirSync(pnpmDir).find((name) => name.startsWith("re2@"));
	return entry === undefined
		? null
		: join(pnpmDir, entry, "node_modules", "re2");
}

// --- 1. the built UI -------------------------------------------------------
if (!flag("--skip-build")) {
	step("build the UI (vite)");
	pnpm(["-C", "ui", "build"], ROOT);
}
const uiDist = join(ROOT, "ui", "dist");
if (!existsSync(join(uiDist, "index.html"))) {
	console.error(`no built UI at ${uiDist} (run without --skip-build)`);
	process.exit(1);
}

// --- 2. production dependency closure --------------------------------------
step("deploy production dependencies into staging");
rmSync(stagingDir, { recursive: true, force: true });
mkdirSync(stagingDir, { recursive: true });
for (const pkg of ["engine"]) {
	pnpm(
		[
			"--filter",
			`@burpclone/${pkg}`,
			"deploy",
			"--prod",
			"--legacy",
			"--ignore-scripts",
			"--config.node-linker=hoisted",
			relative(ROOT, join(stagingDir, pkg)),
		],
		ROOT,
	);
}

// --- 3. assemble -----------------------------------------------------------
step(`assemble ${bundleDir}`);
rmSync(bundleDir, { recursive: true, force: true });
mkdirSync(bundleDir, { recursive: true });

const skipPackageScratch = (/** @type {string} */ source) =>
	!source.includes("node_modules") && !source.split(/[\\/]/).includes(".tmp");

for (const pkg of ["engine"]) {
	cpSync(join(ROOT, pkg), join(bundleDir, pkg), {
		recursive: true,
		// pnpm deploy can leave nested staging trees under engine/.tmp. Copying
		// them recursively used to hang assembly long before verification.
		filter: skipPackageScratch,
	});
	// Same-drive rename is atomic and avoids a second recursive copy. Deploying
	// directly into the artifact would also leave an engine/dist scratch tree.
	renameSync(
		join(stagingDir, pkg, "node_modules"),
		join(bundleDir, pkg, "node_modules"),
	);
}
cpSync(uiDist, join(bundleDir, "ui", "dist"), { recursive: true });
// the unpacked bridge extension the browser launcher loads into Chromium
cpSync(join(ROOT, "browser-extension"), join(bundleDir, "browser-extension"), {
	recursive: true,
});
cpSync(join(ROOT, "package.json"), join(bundleDir, "package.json"));
cpSync(join(ROOT, "README.md"), join(bundleDir, "README.md"));

step("copy the Node runtime and the locally built native addon");
cpSync(process.execPath, join(bundleDir, basename(process.execPath)));
const re2From = findRe2(join(ROOT, "node_modules"));
const re2To = findRe2(join(bundleDir, "engine", "node_modules"));
if (re2From === null || re2To === null) {
	console.error(
		"re2 not found in the closure — the bundle would fail to start",
	);
	process.exit(1);
}
cpSync(join(re2From, "build"), join(re2To, "build"), { recursive: true });

/** @param {string} name @param {string} body */
function writeLauncher(name, body) {
	writeFileSync(join(bundleDir, name), body, "utf8");
}
writeLauncher(
	"burpclone.cmd",
	[
		"@echo off",
		"rem burpclone — MITM proxy :8080 + API/UI :8081",
		'cd /d "%~dp0"',
		"if not exist data mkdir data",
		'"%~dp0node.exe" engine\\bin\\bc.js serve --ui-dir ui/dist --open-ui %*',
		"",
	].join("\r\n"),
);
writeLauncher(
	"burpclone.sh",
	[
		"#!/bin/sh",
		"# burpclone — MITM proxy :8080 + API/UI :8081",
		'cd "$(dirname "$0")" || exit 1',
		"mkdir -p data",
		'exec ./node engine/bin/bc.js serve --ui-dir ui/dist --open-ui "$@"',
		"",
	].join("\n"),
);
writeLauncher(
	"BUNDLE.txt",
	[
		`burpclone ${version} — portable bundle (${platform})`,
		"",
		"Run:  burpclone.cmd            (or ./burpclone.sh)",
		"The authenticated UI opens automatically; proxy listens on :8080.",
		"",
		"Contains its own Node runtime; nothing to install. State (the project",
		"database, the CA, downloaded browsers) lands in ./data next to this file.",
		"",
		"MCP: run <bundle-node> engine/bin/bc.js mcp --db data/proxy.sqlite from",
		"this directory (node.exe on Windows, ./node elsewhere); see the bundled",
		"README for the MCP entry point.",
		"",
		"Data overrides: --proxy-port, --api-port, --db <path>.",
		"",
	].join("\n"),
);

step("bundle contents");
console.log(`path : ${bundleDir}`);
console.log(`size : ${mb(dirSize(bundleDir))}`);

// --- 4. zip ----------------------------------------------------------------
if (!flag("--no-zip")) {
	step("zip");
	const zip = join(distDir, `${bundleName}.zip`);
	rmSync(zip, { force: true });
	// bsdtar (shipped with Windows 10+) writes a zip from the `.zip` suffix;
	// PowerShell's Compress-Archive is not always loadable (its module failed
	// to autoload on the machine this was written on)
	run("tar", ["-a", "-c", "-f", zip, "-C", distDir, bundleName], ROOT);
	console.log(`zip  : ${zip} (${mb(statSync(zip).size)})`);
}

// --- 5. verify by running it ----------------------------------------------
if (!flag("--skip-verify")) {
	step("verify: boot the bundle and use it");
	const runDir = join(stagingDir, "verify");
	rmSync(runDir, { recursive: true, force: true });
	mkdirSync(runDir, { recursive: true });
	await verifyBundle(bundleDir, runDir);
}

// the verified engine may still hold its SQLite file for a moment
rmSync(stagingDir, {
	recursive: true,
	force: true,
	maxRetries: 5,
	retryDelay: 100,
});
console.log(`\ndone: ${bundleDir}`);
