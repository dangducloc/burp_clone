import crypto from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	Browser,
	buildLaunchFlags,
	computeExecutablePath,
	computeSpkiPin,
	detectBrowserPlatform,
	ensureChromeExecutable,
	launchBrowser,
	PINNED_CHROME_BUILD,
	pickFreePort,
} from "../engine/browser/launcher.js";
import { loadOrCreateCa } from "../engine/proxy/tls/ca.js";

/** @type {Array<() => void>} */
const cleanups = [];

afterEach(() => {
	for (const c of cleanups.reverse()) c();
	cleanups.length = 0;
});

describe("computeSpkiPin", () => {
	it("matches the direct SPKI computation and never carries a sha256/ prefix", async () => {
		const ca = await loadOrCreateCa(mkdtempSync(join(tmpdir(), "bc-ca-")));
		cleanups.push(() => undefined);
		const pin = computeSpkiPin(ca.certPem);
		const expected = crypto
			.createHash("sha256")
			.update(
				/** @type {Buffer} */ (
					new crypto.X509Certificate(ca.certPem).publicKey.export({
						type: "spki",
						format: "der",
					})
				),
			)
			.digest("base64");
		expect(pin).toBe(expected);
		expect(pin).toMatch(/^[A-Za-z0-9+/]{43}=$/);
		expect(pin.startsWith("sha256/")).toBe(false);
	});

	it("is stable for the same CA file", async () => {
		const dir = mkdtempSync(join(tmpdir(), "bc-ca-"));
		const ca1 = await loadOrCreateCa(dir);
		const ca2 = await loadOrCreateCa(dir);
		expect(computeSpkiPin(ca1.certPem)).toBe(computeSpkiPin(ca2.certPem));
	});
});

describe("buildLaunchFlags", () => {
	it("carries the exact M3 contract", () => {
		const flags = buildLaunchFlags({
			profileDir: "C:\\tmp\\prof",
			proxyHost: "127.0.0.1",
			proxyPort: 8080,
			spkiPin: "AbCd+/=",
			url: "http://localhost:3000/",
		});
		expect(flags[0]).toBe("--user-data-dir=C:\\tmp\\prof");
		expect(flags).toContain("--proxy-server=127.0.0.1:8080");
		expect(flags).toContain("--proxy-bypass-list=<-loopback>");
		expect(flags).toContain("--ignore-certificate-errors-spki-list=AbCd+/=");
		expect(flags).toContain("--disable-quic");
		expect(flags).toContain("--disable-background-networking");
		expect(flags).toContain("--hide-crash-restore-bubble");
		expect(flags.at(-1)).toBe("http://localhost:3000/");
	});

	it("never prefixes the SPKI pin (Chromium matches nothing with sha256/)", () => {
		const flags = buildLaunchFlags({
			profileDir: "p",
			proxyHost: "127.0.0.1",
			proxyPort: 8080,
			spkiPin: "AbCd+/=",
		});
		expect(flags.join(" ").includes("sha256/")).toBe(false);
	});

	it("appends extraArgs last (headless probes rely on it)", () => {
		const flags = buildLaunchFlags({
			profileDir: "p",
			proxyHost: "127.0.0.1",
			proxyPort: 8080,
			spkiPin: "x",
			extraArgs: ["--headless=new", "--dump-dom"],
		});
		expect(flags.slice(-2)).toEqual(["--headless=new", "--dump-dom"]);
	});

	it("loads only the bridge extension when one is given", () => {
		const base = {
			profileDir: "C:\\tmp\\prof",
			proxyHost: "127.0.0.1",
			proxyPort: 8080,
			spkiPin: "AbCd+/=",
		};
		expect(
			buildLaunchFlags(base).some((f) => f.startsWith("--load-extension")),
		).toBe(false);
		const flags = buildLaunchFlags({
			...base,
			extensionDir: "E:\\repo\\browser-extension",
		});
		expect(flags).toContain("--load-extension=E:\\repo\\browser-extension");
		// and nothing else may load: a stray extension would ride along otherwise
		expect(flags).toContain(
			"--disable-extensions-except=E:\\repo\\browser-extension",
		);
	});

	it("adds the DevTools port only when asked (M7 CDP is opt-in)", () => {
		const base = {
			profileDir: "p",
			proxyHost: "127.0.0.1",
			proxyPort: 8080,
			spkiPin: "x",
		};
		expect(
			buildLaunchFlags(base).join(" ").includes("--remote-debugging-port"),
		).toBe(false);
		expect(buildLaunchFlags({ ...base, debugPort: 9333 })).toContain(
			"--remote-debugging-port=9333",
		);
	});
});

describe("pickFreePort", () => {
	it("returns a bindable ephemeral port", async () => {
		const port = await pickFreePort();
		expect(Number.isInteger(port)).toBe(true);
		expect(port > 0 && port < 65536).toBe(true);
		const net = await import("node:net");
		const srv = net.createServer();
		await new Promise((resolve, reject) => {
			srv.once("error", reject);
			srv.listen(port, "127.0.0.1", () => resolve(undefined));
		});
		await new Promise((resolve) => srv.close(() => resolve(undefined)));
	}, 10000);
});

describe("ensureChromeExecutable", () => {
	it("reuses the pinned build when it is already in the cache", () => {
		const cacheDir = mkdtempSync(join(tmpdir(), "bc-cft-"));
		const expected = computeExecutablePath({
			browser: Browser.CHROME,
			buildId: PINNED_CHROME_BUILD,
			cacheDir,
			platform: detectBrowserPlatform(),
		});
		mkdirSync(join(expected, ".."), { recursive: true });
		writeFileSync(expected, "fake");
		return ensureChromeExecutable({ cacheDir }).then((result) => {
			expect(result.downloaded).toBe(false);
			expect(result.executablePath).toBe(expected);
			expect(result.buildId).toBe(PINNED_CHROME_BUILD);
			expect(existsSync(result.executablePath)).toBe(true);
		});
	});
});

describe("launchBrowser clean-up on close", () => {
	it("removes the profile directory when the spawned process exits", async () => {
		const profileDir = mkdtempSync(join(tmpdir(), "bc-profile-"));
		// node itself as a stand-in browser: it exits immediately on unknown
		// flags, which is all the cleanup path needs
		const launched = launchBrowser({
			executablePath: process.execPath,
			spkiPin: "x",
			proxy: { port: 1 },
			profileDir,
			extraArgs: ["--this-is-not-a-node-flag"],
		});
		await launched.done;
		expect(existsSync(profileDir)).toBe(false);
	}, 10000);

	it("close() kills the browser and still cleans up", async () => {
		const profileDir = mkdtempSync(join(tmpdir(), "bc-profile-"));
		// a node -e script that lives until killed
		const launched = launchBrowser({
			executablePath: process.execPath,
			spkiPin: "x",
			proxy: { port: 1 },
			profileDir,
			extraArgs: ["-e", "setInterval(() => {}, 1000)"],
		});
		await new Promise((r) => setTimeout(r, 300));
		launched.close();
		await launched.done;
		expect(existsSync(profileDir)).toBe(false);
	}, 10000);
});
