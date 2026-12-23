import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	registerStaticUi,
	resolveStaticPath,
	UI_MIME,
} from "../engine/api/static.js";
import { openDb } from "../engine/store/repo.js";
import { createApiTestApp } from "./helpers/api.js";

/** @type {string[]} */
const tempDirs = [];

afterEach(() => {
	for (const d of tempDirs) {
		rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
	tempDirs.length = 0;
});

/** A miniature `ui/dist`: the shell, one hashed asset and a nested dir. */
function uiDir() {
	const dir = mkdtempSync(join(tmpdir(), "bc-ui-"));
	tempDirs.push(dir);
	writeFileSync(join(dir, "index.html"), "<!doctype html><div id=root></div>");
	writeFileSync(join(dir, "assets.js"), "export const x = 1;");
	mkdirSync(join(dir, "deep"));
	writeFileSync(join(dir, "deep", "logo.svg"), "<svg/>");
	return dir;
}

describe("static UI serving", () => {
	it("resolves the shell, assets and nested files", () => {
		const dir = uiDir();
		expect(resolveStaticPath(dir, "/")).toMatch(/index\.html$/);
		expect(resolveStaticPath(dir, "/index.html?x=1")).toMatch(/index\.html$/);
		expect(resolveStaticPath(dir, "/assets.js")).toMatch(/assets\.js$/);
		expect(resolveStaticPath(dir, "/deep/logo.svg")).toMatch(/logo\.svg$/);
	});

	it("falls back to the shell for extension-less UI routes", () => {
		const dir = uiDir();
		expect(resolveStaticPath(dir, "/repeater")).toMatch(/index\.html$/);
		expect(resolveStaticPath(dir, "/repeater/3")).toMatch(/index\.html$/);
		expect(resolveStaticPath(dir, "/repeater/3?q=1")).toMatch(/index\.html$/);
		// a missing asset keeps its honest 404 (null)
		expect(resolveStaticPath(dir, "/repeater/missing.js")).toBeNull();
	});

	it("refuses to escape the directory", () => {
		const dir = uiDir();
		for (const attempt of [
			"/../secret.html",
			"/deep/../../secret.html",
			"/%2e%2e/secret.html",
			"/%2e%2e%2fsecret.html",
			"/..%5csecret.html",
			"/deep/..%2f..%2fsecret.html",
			"/secret.html%00.png",
			"/%ZZ",
			"/deep\\logo.svg",
		]) {
			expect(resolveStaticPath(dir, attempt)).toBeNull();
		}
	});

	it("only serves the extensions the bundle ships", () => {
		const dir = uiDir();
		writeFileSync(join(dir, "notes.md"), "# nope");
		expect(resolveStaticPath(dir, "/notes.md")).toBeNull();
		expect(resolveStaticPath(dir, "/missing.js")).toBeNull();
		expect(Object.keys(UI_MIME)).toContain(".js");
	});

	it("serves the shell with a policy and 404s everything else", async () => {
		const dir = uiDir();
		const app = createApiTestApp({ db: openDb(":memory:") });
		expect(registerStaticUi(app, { dir })).toBe(true);
		await app.ready();

		const shell = await app.inject({ method: "GET", url: "/" });
		expect(shell.statusCode).toBe(200);
		expect(shell.headers["content-type"]).toContain("text/html");
		expect(shell.headers["content-security-policy"]).toContain(
			"default-src 'self'",
		);
		const badHost = await app.inject({
			method: "GET",
			url: "/",
			headers: { host: "attacker.test" },
		});
		expect(badHost.statusCode).toBe(403);
		const asset = await app.inject({ method: "GET", url: "/assets.js" });
		expect(asset.statusCode).toBe(200);
		expect(asset.headers["content-type"]).toContain("text/javascript");
		// a deep link into a UI route serves the shell, with the shell's CSP
		const deepLink = await app.inject({ method: "GET", url: "/repeater/3" });
		expect(deepLink.statusCode).toBe(200);
		expect(deepLink.headers["content-type"]).toContain("text/html");
		expect(deepLink.headers["content-security-policy"]).toContain(
			"default-src 'self'",
		);
		// the API keeps working next to the wildcard
		const api = await app.inject({ method: "GET", url: "/v1/flows" });
		expect(api.statusCode).toBe(200);
		const traversal = await app.inject({
			method: "GET",
			url: "/../package.json",
		});
		expect([400, 404]).toContain(traversal.statusCode);
		const missing = await app.inject({ method: "GET", url: "/nope.js" });
		expect(missing.statusCode).toBe(404);
		await app.close();
	});

	it("reports a missing ui directory instead of serving nothing", () => {
		const app = createApiTestApp({ db: openDb(":memory:") });
		expect(registerStaticUi(app, { dir: join(tmpdir(), "bc-none") })).toBe(
			false,
		);
		expect(() =>
			createApiTestApp({
				db: openDb(":memory:"),
				uiDir: join(tmpdir(), "bc-none"),
			}),
		).toThrow(/ui-dir does not exist/);
	});
});
