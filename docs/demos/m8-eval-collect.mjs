// M8 eval fixture crawl — plain-HTTP pass of Juice Shop + DVWA.
//
// The M8 eval set (agent/evals/questions.js) was written against a specific
// crawl: Juice Shop on :3000 and DVWA on :4280, every request recorded as a
// flow. This script reproduces that crawl through the engine's proxy so the
// fixture DB can be rebuilt from scratch if it is ever lost.
//
//   # terminal 1 — engine with a DB/blobs pair for the fixture
//   node engine/bin/bc.js serve --proxy-port 8088 --db data/s1-crawl/s1.sqlite
//   # terminal 2 — labs up (pnpm lab:up), then:
//   node docs/demos/m8-eval-collect.mjs
//   node docs/demos/m8-eval-collect-testfire.mjs
//
// Then point the eval at it (the default already is):
//   node docs/demos/m8-chat-eval.mjs --db data/s1-crawl/s1.sqlite
//
// Ported from the S1 spike's collect.mjs when the spike was deleted; the only
// change is that the proxy port and output path are flags instead of constants.
// Uses absolute-form request targets (plain HTTP proxying), no dependencies.

import { mkdirSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { dirname, resolve } from "node:path";

/** @param {string} name @returns {string | undefined} */
function flagValue(name) {
	const i = process.argv.indexOf(name);
	return i === -1 ? undefined : process.argv[i + 1];
}

const PROXY_PORT = Number(flagValue("--proxy-port") ?? 8088);
const OUT = resolve(flagValue("--out") ?? "data/s1-crawl/collect-log.json");
const UA = "burpclone-eval-crawl/0.1";
const transcript = [];

/** @param {string} url absolute target URL */
function throughProxy(url, opts = {}) {
	const target = new URL(url);
	return new Promise((resolve_, reject) => {
		const headers = {
			host: target.host,
			"user-agent": UA,
			...(opts.headers ?? {}),
		};
		if (opts.body !== undefined && headers["content-type"] === undefined) {
			headers["content-type"] = "application/x-www-form-urlencoded";
		}
		// node:http defaults to Transfer-Encoding: chunked without this, and
		// PHP behind Apache does not decode chunked request bodies
		if (opts.body !== undefined && headers["content-length"] === undefined) {
			headers["content-length"] = Buffer.byteLength(opts.body);
		}
		const req = request({
			host: "127.0.0.1",
			port: PROXY_PORT,
			method: opts.method ?? "GET",
			// absolute-form request-target: the proxy parses and forwards it
			path: target.href,
			headers,
		});
		req.setTimeout(30000, () => req.destroy(new Error("timeout")));
		req.on("error", reject);
		req.on("response", (res) => {
			const chunks = [];
			let size = 0;
			res.on("data", (c) => {
				size += c.length;
				if (size <= 8 * 1024 * 1024) chunks.push(c);
			});
			res.on("end", () => {
				resolve_({
					status: res.statusCode,
					headers: res.headers,
					setCookies: res.headers["set-cookie"] ?? [],
					body: Buffer.concat(chunks),
				});
			});
		});
		if (opts.body !== undefined) req.write(opts.body);
		req.end();
	});
}

/** minimal cookie jar: jar[origin] = "a=1; b=2" — key by origin, not
 * hostname, so localhost:3000 and localhost:4280 stay separate */
const jar = {};
function absorbCookies(url, setCookies) {
	const target = new URL(url);
	const key = target.origin;
	const prev = jar[key] ?? "";
	const map = new Map(
		prev
			.split("; ")
			.filter(Boolean)
			.map((c) => [c.slice(0, c.indexOf("=")), c]),
	);
	for (const line of setCookies) {
		const pair = line.split(";")[0];
		if (pair.includes("=")) {
			map.set(pair.slice(0, pair.indexOf("=")), pair);
		}
	}
	jar[key] = [...map.values()].join("; ");
}
function cookiesFor(url) {
	return jar[new URL(url).origin] ?? "";
}

async function step(name, url, opts = {}) {
	const merged = { ...opts, headers: { ...(opts.headers ?? {}) } };
	const existing = cookiesFor(url);
	if (existing) merged.headers.cookie = existing;
	try {
		const res = await throughProxy(url, merged);
		absorbCookies(url, res.setCookies);
		const snippet = res.body.subarray(0, 400).toString("utf8");
		const entry = {
			name,
			url,
			method: opts.method ?? "GET",
			status: res.status,
			bodyLen: res.body.length,
			snippet,
		};
		transcript.push(entry);
		console.log(
			`${String(res.status).padEnd(4)} ${String(res.body.length).padStart(7)}  ${name}  ${url}`,
		);
		return res;
	} catch (err) {
		transcript.push({ name, url, error: String(err) });
		console.log(`ERR  ${name}  ${url}  ${err.message ?? err}`);
		return null;
	}
}

// --- Juice Shop (localhost:3000) -------------------------------------------
const JS = "http://localhost:3000";

await step("js-home", `${JS}/`);
await step("js-main-js", `${JS}/main.js`);
await step("js-styles", `${JS}/styles.css`);
await step("js-product-search", `${JS}/rest/products/search?q=`);
await step("js-api-product-1", `${JS}/api/Products/1`);
await step("js-api-feedbacks-1", `${JS}/api/Feedbacks/1`);
await step("js-whoami", `${JS}/rest/user/whoami`);
await step("js-app-version", `${JS}/rest/admin/application-version`);
await step("js-basket-1-anon", `${JS}/rest/basket/1`);
await step("js-404", `${JS}/this/does/not/exist`);
await step(
	"js-redirect",
	`${JS}/redirect?to=https://github.com/bkimminich/juice-shop`,
);

const login = await step("js-login", `${JS}/rest/user/login`, {
	method: "POST",
	headers: { "content-type": "application/json" },
	body: JSON.stringify({ email: "admin@juice-sh.op", password: "admin123" }),
});
let token = null;
if (login && login.status === 200) {
	try {
		token =
			JSON.parse(login.body.toString("utf8"))?.authentication?.token ?? null;
	} catch {
		/* login body not JSON */
	}
}
console.log(`login token: ${token ? `yes (${token.length} chars)` : "NO"}`);
if (token) {
	await step("js-basket-1-auth", `${JS}/rest/basket/1`, {
		headers: { authorization: `Bearer ${token}` },
	});
	await step("js-wallet-balance", `${JS}/rest/wallet/balance`, {
		headers: { authorization: `Bearer ${token}` },
	});
	await step("js-api-feedbacks-auth", `${JS}/api/Feedbacks/1`, {
		headers: { authorization: `Bearer ${token}` },
	});
}

// --- DVWA (localhost:4280) --------------------------------------------------
const DVWA = "http://localhost:4280";

const loginPage = await step("dvwa-login-page", `${DVWA}/login.php`);
const pageHtml = loginPage ? loginPage.body.toString("utf8") : "";
// setup: first boot needs the database created before login works
if (pageHtml.includes("setup") || pageHtml.includes("Could not connect")) {
	const setupPage = await step("dvwa-setup-page", `${DVWA}/setup.php`);
	const setupHtml = setupPage ? setupPage.body.toString("utf8") : "";
	const setupTokenMatch = setupHtml.match(
		/name=['"]user_token['"]\s+value=['"]([0-9a-f]+)['"]/,
	);
	await step("dvwa-setup-create-db", `${DVWA}/setup.php`, {
		method: "POST",
		body: `create_db=Create+%2F+Reset+Database${setupTokenMatch ? `&user_token=${setupTokenMatch[1]}` : ""}`,
	});
}

const dvwaLogin = await step("dvwa-login-page-2", `${DVWA}/login.php`);
const dvwaHtml = dvwaLogin ? dvwaLogin.body.toString("utf8") : "";
const dvwaTokenMatch = dvwaHtml.match(
	/name=['"]user_token['"]\s+value=['"]([0-9a-f]+)['"]/,
);
await step("dvwa-login", `${DVWA}/login.php`, {
	method: "POST",
	body: `username=admin&password=password&Login=Login${dvwaTokenMatch ? `&user_token=${dvwaTokenMatch[1]}` : ""}`,
});

const index = await step("dvwa-index", `${DVWA}/index.php`);
const indexHtml = index ? index.body.toString("utf8") : "";
const indexToken = indexHtml.match(
	/name=['"]user_token['"]\s+value=['"]([0-9a-f]+)['"]/,
);
await step("dvwa-security-low", `${DVWA}/security.php`, {
	method: "POST",
	body: `security=low&form_security_token=${indexToken ? encodeURIComponent(indexToken[1]) : ""}&SecurityLevelLow=Select`,
});

await step("dvwa-sqli-id1", `${DVWA}/vulnerabilities/sqli/?id=1&Submit=Submit`);
await step(
	"dvwa-sqli-quote",
	`${DVWA}/vulnerabilities/sqli/?id=1%27&Submit=Submit`,
);
await step(
	"dvwa-xss-r",
	`${DVWA}/vulnerabilities/xss_r/?name=%3Cscript%3Ealert(1)%3C%2Fscript%3E`,
);
await step("dvwa-fi-include", `${DVWA}/vulnerabilities/fi/?page=include.php`);
await step("dvwa-instructions", `${DVWA}/instructions.php`);

mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, JSON.stringify(transcript, null, "\t"));
console.log(`\n${transcript.length} requests recorded -> ${OUT}`);
