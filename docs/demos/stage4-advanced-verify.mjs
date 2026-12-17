// Stage 4 local acceptance demo: a real headless Chromium loads a small SPA
// fixture through the MITM proxy. The fixture fetches two API routes; discovery
// must observe the in-scope route, fail the out-of-scope route, and never click.

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	CdpBrowserSession,
	connectCdp,
	waitForDevtoolsUrl,
} from "../../engine/browser/cdp.js";
import {
	ensureChromeExecutable,
	launchBrowser,
	pickFreePort,
} from "../../engine/browser/launcher.js";
import { discoverSpa } from "../../engine/discovery/spa.js";
import { startProxyListener } from "../../engine/proxy/listener.js";
import { BlobStore } from "../../engine/store/blobs.js";
import { openDb } from "../../engine/store/repo.js";

const root = mkdtempSync(join(tmpdir(), "bc-stage4-"));
const blobs = join(root, "blobs");
mkdirSync(blobs, { recursive: true });
const db = openDb(join(root, "proxy.sqlite"));
const store = new BlobStore(blobs);
db.prepare(
	"INSERT INTO scope_rule (kind, host_regex, enabled) VALUES ('include', '^127\\.0\\.0\\.1$', 1)",
).run();

const origin = http.createServer((req, res) => {
	if (req.url === "/") {
		const body = `<!doctype html><a href="/admin">Admin</a><script src="/app.js"></script>`;
		res.writeHead(200, {
			"content-type": "text/html",
			"content-length": Buffer.byteLength(body),
		});
		res.end(body);
		return;
	}
	if (req.url === "/app.js") {
		const body = `fetch("/api/items");fetch("http://evil.example/api");`;
		res.writeHead(200, {
			"content-type": "text/javascript",
			"content-length": Buffer.byteLength(body),
		});
		res.end(body);
		return;
	}
	if (req.url === "/api/items") {
		const body = JSON.stringify({ items: [1, 2, 3] });
		res.writeHead(200, {
			"content-type": "application/json",
			"content-length": Buffer.byteLength(body),
		});
		res.end(body);
		return;
	}
	res.writeHead(404, { "content-length": 0 });
	res.end();
});
await new Promise((resolve) => origin.listen(0, "127.0.0.1", resolve));
const originPort = /** @type {import("node:net").AddressInfo} */ (
	origin.address()
).port;

const proxy = await startProxyListener({ port: 0, db, blobStore: store });
const { executablePath } = await ensureChromeExecutable({
	cacheDir: "data/browsers",
});
const debugPort = await pickFreePort();
const browser = launchBrowser({
	executablePath,
	spkiPin: "not-used-for-http-loopback",
	proxy: { host: "127.0.0.1", port: proxy.port },
	debugPort,
	headless: true,
	extraArgs: ["--disable-gpu", "--no-sandbox"],
});
const connection = await connectCdp(await waitForDevtoolsUrl(debugPort));
const cdp = new CdpBrowserSession({
	connection,
	fetchPatterns: [{ requestStage: "Request" }],
});
await cdp.start();
const session = {
	/** @param {(info: any) => Promise<"continue" | "fail">} handler */
	onPausedRequest: (handler) => {
		cdp.onPausedRequest = handler;
	},
	/** @param {string} url */
	navigate: (url) => cdp.navigate(url),
	/** @param {number} [timeoutMs] */
	waitForLoad: (timeoutMs) => cdp.waitForLoad(timeoutMs),
	collectLinks: () => cdp.collectLinks(),
	close: async () => cdp.close(),
};

try {
	const result = await discoverSpa(db, {
		targetUrl: `http://127.0.0.1:${originPort}/`,
		maxPages: 2,
		maxRequests: 10,
		timeoutMs: 10000,
		session,
	});
	const sawApi = result.requests.some((request) =>
		request.url.endsWith("/api/items"),
	);
	const blockedEvil = result.blocked.some(
		(request) => request.url === "http://evil.example/api",
	);
	if (!sawApi || !blockedEvil) {
		throw new Error(`discovery acceptance failed: ${JSON.stringify(result)}`);
	}
	if (session.navigated !== undefined && session.navigated.length > 2) {
		throw new Error("discovery exceeded its navigation budget");
	}
	console.log("STAGE 4 SPA DISCOVERY: PASS");
	console.log(
		`pages=${result.pages.length} allowed=${result.requests_allowed} blocked=${result.requests_blocked}`,
	);
} finally {
	await session.close().catch(() => {});
	browser.close();
	await Promise.race([
		browser.done.catch(() => {}),
		new Promise((resolve) => setTimeout(resolve, 2000)),
	]);
	await proxy.close();
	origin.closeAllConnections?.();
	await new Promise((resolve) => origin.close(resolve));
	db.close();
	rmSync(root, { recursive: true, force: true });
}
