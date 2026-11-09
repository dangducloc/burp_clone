// S1 testfire crawl: scripted HTTPS requests through the S1 proxy
// (127.0.0.1:8088) so every request lands in data/s1.sqlite. Uses curl.exe
// for CONNECT + MITM (node:http CONNECT tunneling is more code than a
// throwaway crawl needs). -k accepts the engine's MITM leaf certificate.
const PROXY = "http://127.0.0.1:8088";

import { execFileSync } from "node:child_process";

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
