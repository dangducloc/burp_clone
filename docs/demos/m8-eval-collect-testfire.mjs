// M8 eval fixture crawl — HTTPS pass of demo.testfire.net (the third host in
// the eval set). Run after m8-eval-collect.mjs, against the same proxy/DB.
//
//   node docs/demos/m8-eval-collect-testfire.mjs [--proxy-port 8088]
//
// Ported from the S1 spike's collect-testfire.mjs when the spike was deleted;
// the only change is that the proxy port is a flag. Uses curl.exe for CONNECT
// + MITM (node:http CONNECT tunneling is more code than a fixture crawl
// needs); -k accepts the engine's MITM leaf certificate.

import { execFileSync } from "node:child_process";

/** @param {string} name @returns {string | undefined} */
function flagValue(name) {
	const i = process.argv.indexOf(name);
	return i === -1 ? undefined : process.argv[i + 1];
}

const PROXY = `http://127.0.0.1:${flagValue("--proxy-port") ?? 8088}`;

const TF = "https://demo.testfire.net";
const jar = new Map(); // cookie name -> pair
/** @param {string} cookies */
function absorb(cookies) {
	for (const pair of cookies.split("\n").filter(Boolean)) {
		const name = pair.slice(0, pair.indexOf("="));
		jar.set(name, pair.split(";")[0]);
	}
}
const cookieHeader = () => [...jar.values()].join("; ");

/** @param {string} name @param {string} path @param {string[]} extra @param {string} [body] */
function step(name, path, extra = [], body = undefined) {
	const args = [
		"-sk",
		"-x",
		PROXY,
		`${TF}${path}`,
		"-D",
		"-",
		"-o",
		"nul",
		...extra,
	];
	if (cookieHeader()) args.push("-H", `Cookie: ${cookieHeader()}`);
	if (body !== undefined) args.push("--data-raw", body);
	const out = execFileSync("curl.exe", args, { encoding: "utf8" });
	for (const line of out.split(/\r?\n/)) {
		if (/^set-cookie:/i.test(line)) absorb(line.slice(12).trim());
	}
	const status = out.match(/HTTP\/[\d.]+\s+(\d+)/)?.[1] ?? "?";
	console.log(`${status.padEnd(4)} ${name}  ${path}`);
	return status;
}

step("tf-home", "/");
step("tf-index-personal", "/index.jsp?content=personal.htm");
step("tf-index-inside", "/index.jsp?content=inside.htm");
step("tf-index-contact", "/index.jsp?content=inside_contact.htm");
step("tf-index-privacy", "/index.jsp?content=privacy.htm");
step("tf-login-page", "/login.jsp");
step("tf-search", "/search.jsp?query=account");
step("tf-feedback", "/feedback.jsp");
step("tf-status", "/status_check.jsp");
step("tf-404", "/no/such/page.jsp");
step("tf-sqlid", "/search.jsp?query=';select--");
// default demo credentials: jsmith / demo1234
step("tf-login", "/doLogin", [], "uid=jsmith&passw=demo1234&btnSubmit=Login");
step("tf-bank-main", "/bank/main.jsp");
step("tf-bank-transaction", "/bank/transaction.jsp");
step("tf-bank-customize", "/bank/customize.jsp");
step("tf-logout", "/logout.jsp");
