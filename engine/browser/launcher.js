import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	Browser,
	computeExecutablePath,
	detectBrowserPlatform,
	install,
} from "@puppeteer/browsers";

export { Browser, computeExecutablePath, detectBrowserPlatform };

/**
 * Chrome for Testing build pinned for reproducibility (ADR-6). Upgrade =
 * change this constant and re-verify the flags still work.
 */
export const PINNED_CHROME_BUILD = "155.0.8059.84";

/**
 * Plain RFC 7469 base64 SPKI fingerprint of the CA certificate — the format
 * Chromium's --ignore-certificate-errors-spki-list expects. A "sha256/"
 * prefix silently matches nothing (see docs/adr/gate-a-record.md).
 * @param {string} certPem
 * @returns {string}
 */
export function computeSpkiPin(certPem) {
	const cert = new crypto.X509Certificate(certPem);
	const spki = /** @type {Buffer} */ (
		cert.publicKey.export({ type: "spki", format: "der" })
	);
	return crypto.createHash("sha256").update(spki).digest("base64");
}

/**
 * Reserves an ephemeral free port for the DevTools endpoint (M7). The
 * socket is released before Chrome binds it — the tiny race is local
 * and harmless. Chromium binds --remote-debugging-port to 127.0.0.1
 * only, which is the whole CDP security boundary.
 * @param {string} [host]
 * @returns {Promise<number>}
 */
export function pickFreePort(host = "127.0.0.1") {
	return new Promise((resolve, reject) => {
		const srv = net.createServer();
		srv.once("error", reject);
		srv.listen(0, host, () => {
			const addr = srv.address();
			const port = typeof addr === "object" && addr !== null ? addr.port : 0;
			srv.close(() => {
				srv.off("error", reject);
				resolve(port);
			});
		});
	});
}

/**
 * @typedef {Object} LaunchFlagsOptions
 * @property {string} profileDir - fresh directory per run
 * @property {string} proxyHost
 * @property {number} proxyPort
 * @property {string} spkiPin
 * @property {number} [debugPort] - DevTools port for the M7 CDP session
 * @property {string} [url] - page to open on startup
 * @property {string} [extensionDir] - unpacked extension to load (the
 *   burpclone bridge: DOM sink reporting + send-to-Repeater). Only that
 *   directory is allowed, so a stray extension in the profile cannot ride
 *   along.
 * @property {string[]} [extraArgs]
 */

/**
 * Builds the Chromium command line. Pure so tests can assert the exact
 * contract: proxy + loopback forced through it + SPKI-pinned CA + QUIC off
 * + background traffic off + no first-run noise.
 * @param {LaunchFlagsOptions} opts
 * @returns {string[]}
 */
export function buildLaunchFlags(opts) {
	return [
		`--user-data-dir=${opts.profileDir}`,
		`--proxy-server=${opts.proxyHost}:${opts.proxyPort}`,
		"--proxy-bypass-list=<-loopback>",
		`--ignore-certificate-errors-spki-list=${opts.spkiPin}`,
		...(opts.debugPort !== undefined
			? [`--remote-debugging-port=${opts.debugPort}`]
			: []),
		...(opts.extensionDir !== undefined
			? [
					`--load-extension=${opts.extensionDir}`,
					`--disable-extensions-except=${opts.extensionDir}`,
				]
			: []),
		"--disable-quic",
		"--no-first-run",
		"--disable-background-networking",
		"--disable-default-apps",
		"--no-default-browser-check",
		"--hide-crash-restore-bubble",
		...(opts.url ? [opts.url] : []),
		...(opts.extraArgs ?? []),
	];
}

/**
 * @typedef {Object} EnsureChromeOptions
 * @property {string} cacheDir - created on demand; reused across runs
 * @property {string} [buildId] - defaults to the pinned build
 */

/**
 * @typedef {Object} EnsureChromeResult
 * @property {string} executablePath
 * @property {string} buildId
 * @property {boolean} downloaded - true when the browser had to be fetched
 */

/**
 * Resolves the pinned Chrome for Testing executable, downloading it into
 * `cacheDir` (via @puppeteer/browsers) when missing. Reuses whatever is
 * already on disk, so the Gate A cache under data/browsers keeps working.
 * @param {EnsureChromeOptions} opts
 * @returns {Promise<EnsureChromeResult>}
 */
export async function ensureChromeExecutable(opts) {
	const buildId = opts.buildId ?? PINNED_CHROME_BUILD;
	const platform = detectBrowserPlatform();
	const executablePath = computeExecutablePath({
		browser: Browser.CHROME,
		buildId,
		cacheDir: opts.cacheDir,
		platform,
	});
	if (existsSync(executablePath)) {
		return { executablePath, buildId, downloaded: false };
	}
	const result = await install({
		browser: Browser.CHROME,
		buildId,
		cacheDir: opts.cacheDir,
		platform,
	});
	return {
		executablePath: result.executablePath,
		buildId,
		downloaded: true,
	};
}

/**
 * @typedef {Object} LaunchOptions
 * @property {string} executablePath
 * @property {string} spkiPin
 * @property {{ host?: string, port: number }} proxy
 * @property {number} [debugPort] - DevTools port; omit to run without CDP
 * @property {string} [profileDir] - a fresh temp profile per run by default
 * @property {string} [url] - page to open on startup
 * @property {string} [extensionDir] - unpacked extension to load
 * @property {boolean} [headless]
 * @property {string[]} [extraArgs]
 */

/**
 * @typedef {Object} LaunchedBrowser
 * @property {import("node:child_process").ChildProcess} process
 * @property {string} profileDir
 * @property {number | null} debugPort - DevTools port when CDP is enabled
 * @property {Promise<void>} done - resolves when the browser exits; the
 *   profile directory is removed by then (clean-up on close)
 * @property {() => void} close - kills the browser process
 */

/**
 * Spawns the browser with the M3 flag contract and cleans the profile up
 * when it exits. The profile is fresh per run — shared profiles inherit
 * remembered certificate bypasses and crash-restore bubbles (Gate A lesson).
 * @param {LaunchOptions} opts
 * @returns {LaunchedBrowser}
 */
export function launchBrowser(opts) {
	const profileDir =
		opts.profileDir ?? mkdtempSync(join(tmpdir(), "bc-profile-"));
	const flags = buildLaunchFlags({
		profileDir,
		proxyHost: opts.proxy.host ?? "127.0.0.1",
		proxyPort: opts.proxy.port,
		spkiPin: opts.spkiPin,
		debugPort: opts.debugPort,
		url: opts.url,
		extensionDir: opts.extensionDir,
		extraArgs: [
			...(opts.headless ? ["--headless=new"] : []),
			...(opts.extraArgs ?? []),
		],
	});
	const child = spawn(opts.executablePath, flags, { stdio: "ignore" });
	const cleanup = () => {
		try {
			rmSync(profileDir, { recursive: true, force: true });
		} catch {
			// a lingering lock on Windows is harmless: temp dir, OS-cleaned
		}
	};
	const done = new Promise(
		/** @param {(value: void | PromiseLike<void>) => void} resolve */
		(resolve) => {
			child.once("exit", () => {
				cleanup();
				resolve();
			});
			child.once("error", () => {
				cleanup();
				resolve();
			});
		},
	);
	return {
		process: child,
		profileDir,
		debugPort: opts.debugPort ?? null,
		done,
		close: () => {
			if (child.exitCode === null && !child.killed) child.kill();
		},
	};
}
