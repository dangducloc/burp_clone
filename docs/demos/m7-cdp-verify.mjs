import { mkdtempSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectCdp } from "../../engine/browser/cdp.js";
import {
	computeSpkiPin,
	ensureChromeExecutable,
	launchBrowser,
	pickFreePort,
} from "../../engine/browser/launcher.js";
import { createBrowserRecorder } from "../../engine/browser/recorder.js";
import { startProxyListener } from "../../engine/proxy/listener.js";
import { loadOrCreateCa } from "../../engine/proxy/tls/ca.js";
import { BlobStore } from "../../engine/store/blobs.js";
import {
	addScopeRule,
	listBrowserEvents,
	listFlows,
	openDb,
} from "../../engine/store/repo.js";

// M7 Gate-B verification (re-runnable): launches the pinned Chrome for
// Testing headless, pre-wired to the proxy + CDP session exactly like
// `bc browser open` does, drives a few navigations with subresources
// plus one out-of-scope navigation, then measures:
//   1. what share of proxy flows correlated to a browser tab (>= 95%)
//   2. what share of correlations are high-confidence
//   3. that the out-of-scope navigation was blocked by the engine and
//      never reached the proxy
// Usage:
//   node docs/demos/m7-cdp-verify.mjs              # built-in local origin
//   node docs/demos/m7-cdp-verify.mjs http://localhost:3000   # e.g. Juice Shop

const sleep = (/** @type {number} */ ms) =>
	new Promise((r) => setTimeout(r, ms));

const argBase = process.argv[2];
/** @type {string} */
let originBase;
/** @type {http.Server | null} */
let origin = null;

const escapeRegex = (/** @type {string} */ s) =>
	s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

if (argBase === undefined) {
	// 1a. a small origin with pages that pull several subresources each
	//     (stands in for the lab; Juice Shop gives the same traffic shape)
	origin = http.createServer((req, res) => {
		const url = /** @type {string} */ (req.url);
		if (url.startsWith("/asset") || url.startsWith("/style")) {
			res.writeHead(200, { "content-type": "text/plain" });
			res.end("x");
			return;
		}
		const page = `<!doctype html>
		<link rel="stylesheet" href="/style.css" />
		<link rel="stylesheet" href="/style2.css" />
		<script src="/asset1.js"></script>
		<script src="/asset2.js"></script>
		<img src="/asset3.png" />`;
		res.writeHead(200, { "content-type": "text/html" });
		res.end(page);
	});
	await new Promise((r) => origin?.listen(0, "127.0.0.1", () => r(undefined)));
	originBase = `http://127.0.0.1:${/** @type {{ port: number }} */ (origin.address()).port}`;
} else {
	// 1b. an external target (Juice Shop, DVWA, any lab)
	originBase = argBase.replace(/\/+$/, "");
}

const originHost = new URL(originBase).hostname;

// 2. engine stack: proxy + MITM CA + in-memory project db
const ca = await loadOrCreateCa(mkdtempSync(join(tmpdir(), "m7-ca-")));
const db = openDb(":memory:");
const blobStore = new BlobStore(mkdtempSync(join(tmpdir(), "m7-blobs-")));
const proxy = await startProxyListener({ port: 0, db, ca, blobStore });

// 3. scope: the target host is in, everything else is out
addScopeRule(db, {
	kind: "include",
	hostRegex: `^${escapeRegex(originHost)}$`,
	note: "m7 verify",
});

// 4. the pinned browser, headless, through the proxy, with CDP on
const { executablePath } = await ensureChromeExecutable({
	cacheDir: join(process.cwd(), "data/browsers"),
});
const spkiPin = computeSpkiPin(ca.certPem);
const debugPort = await pickFreePort();
const launched = launchBrowser({
	executablePath,
	spkiPin,
	proxy: { host: "127.0.0.1", port: proxy.port },
	url: "about:blank",
	debugPort,
	headless: true,
});

// 5. the M7 recorder: tab tracking, correlation, navigation blocking
const recorder = await createBrowserRecorder({ db, debugPort });
console.log(
	`browser headless, cdp 127.0.0.1:${debugPort}, proxy :${proxy.port}`,
);

// 6. driver: a second CDP connection straight to the page target,
//    only to navigate (the recorder observes on its own connection)
const pageWsUrl = await (async () => {
	const list = await (
		await fetch(`http://127.0.0.1:${debugPort}/json/list`)
	).json();
	const page =
		/** @type {Array<{type: string, webSocketDebuggerUrl: string}>} */ (
			list
		).find((t) => t.type === "page");
	if (page === undefined) throw new Error("no page target found");
	return page.webSocketDebuggerUrl;
})();
const driver = await connectCdp(pageWsUrl);
await driver.send("Page.enable");

const navigate = async (/** @type {string} */ url) => {
	await driver.send("Page.navigate", { url });
	await sleep(600); // let the subresources flow through the pipeline
};

// 7. drive: load the target a few times, then an out-of-scope hop
//    (blocked in the engine before any DNS or network happens)
const inScopePages =
	argBase === undefined
		? ["/page1", "/page2", "/page3", "/page1"]
		: ["/", "/", "/"];
for (const path of inScopePages) {
	await navigate(`${originBase}${path}`);
}
await navigate("http://out-of-scope.example/");
await sleep(1500); // batch writer flush + late responses settle

// 8. measure. Page traffic = in-scope flows (host 127.0.0.1). Chrome's
//    own background services (update/sync checks) also cross the proxy
//    as tier-1 traffic flagged out-of-scope (ADR-9) and have no page
//    session, so they can never correlate — they are not failures.
const flows = listFlows(db, { source: "proxy", limit: 10000 });
const events = listBrowserEvents(db, { limit: 10000 });
const correlations = events.filter((e) => e.kind === "correlation");
const blocked = events.filter((e) => e.kind === "nav_blocked");
const highConf = correlations.filter((e) => e.confidence >= 0.9);
const pageFlows = flows.filter((f) => f.host === originHost);
const outOfScopeFlows = flows.filter((f) => f.host === "out-of-scope.example");
const correlatedFlows = new Set(correlations.map((e) => e.flow_id));

const corrRate =
	pageFlows.length === 0 ? 0 : correlations.length / pageFlows.length;
const highRate =
	correlations.length === 0 ? 0 : highConf.length / correlations.length;
const pass =
	correlations.length > 0 &&
	corrRate >= 0.95 &&
	highRate >= 0.9 &&
	blocked.length === 1 &&
	outOfScopeFlows.length === 0 &&
	pageFlows.every((f) => f.in_scope === 1);

console.log(`
proxy flows (total)    : ${flows.length} (page: ${pageFlows.length}, background: ${flows.length - pageFlows.length})
page flows correlated : ${correlations.length}/${pageFlows.length} (${(corrRate * 100).toFixed(1)}%)
high confidence (0.9)  : ${highConf.length} (${(highRate * 100).toFixed(1)}%)
distinct tabs seen     : ${new Set(correlations.map((e) => e.tab_id)).size}
blocked navigations    : ${blocked.length} -> ${blocked.map((b) => b.url).join(", ")}
out-of-scope flows     : ${outOfScopeFlows.length} (must be 0 — blocked before the proxy)
page flows in_scope    : ${pageFlows.filter((f) => f.in_scope === 1).length}/${pageFlows.length}
unmatched page flows   : ${
	pageFlows
		.filter((f) => !correlatedFlows.has(f.id))
		.map((f) => `#${f.id} ${f.method} ${f.target}`)
		.join("  ") || "none"
}
result                 : ${pass ? "PASS — Gate B M7 criteria met" : "FAIL"}`);

// 9. clean up
await driver.close();
await recorder.close();
launched.close();
await launched.done;
await proxy.close();
if (origin !== null) {
	await new Promise((r) => origin.close(() => r(undefined)));
}
process.exit(pass ? 0 : 1);
