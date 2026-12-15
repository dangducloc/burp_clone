// Boot verification for the portable bundle. Kept separate from package.mjs so
// both files stay below the source-line limit.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import net from "node:net";
import { basename, join } from "node:path";

/** @returns {Promise<number>} */
function freePort() {
	return new Promise((done) => {
		const probe = net.createServer();
		probe.listen(0, "127.0.0.1", () => {
			const address = probe.address();
			const port =
				typeof address === "object" && address !== null ? address.port : 0;
			probe.close(() => done(port));
		});
	});
}

/** @param {string} url @param {RequestInit} [init] */
async function request(url, init) {
	const res = await fetch(url, init);
	return { status: res.status, text: await res.text(), headers: res.headers };
}

/**
 * @param {string} bundleDir
 * @param {string} runDir
 */
export async function verifyBundle(bundleDir, runDir) {
	const proxyPort = await freePort();
	const apiPort = await freePort();
	const oastPort = await freePort();
	const nodeExe = join(bundleDir, basename(process.execPath));
	const server = spawn(
		nodeExe,
		[
			join(bundleDir, "engine", "bin", "bc.js"),
			"serve",
			"--proxy-port",
			String(proxyPort),
			"--api-port",
			String(apiPort),
			"--oast-port",
			String(oastPort),
			"--db",
			join(runDir, "proxy.sqlite"),
			"--ui-dir",
			join(bundleDir, "ui", "dist"),
		],
		{ cwd: runDir, stdio: ["ignore", "pipe", "pipe"] },
	);
	let output = "";
	server.stdout.on("data", (chunk) => {
		output += String(chunk);
	});
	server.stderr.on("data", (chunk) => {
		output += String(chunk);
	});

	const base = `http://127.0.0.1:${apiPort}`;
	/** @type {Array<{ name: string, ok: boolean, detail: string }>} */
	const checks = [];
	const deadline = Date.now() + 60_000;
	let runtime;
	while (Date.now() < deadline && runtime === undefined) {
		try {
			const candidate = JSON.parse(
				readFileSync(
					join(runDir, "data", "runtime", `api-${apiPort}.json`),
					"utf8",
				),
			);
			if (candidate.pid === server.pid) runtime = candidate;
		} catch {
			// runtime state has not been atomically published yet
		}
		if (runtime === undefined) await new Promise((r) => setTimeout(r, 100));
	}
	const authorization =
		runtime === undefined ? "" : `Bearer ${runtime.credential}`;
	let up = false;
	while (Date.now() < deadline && !up && runtime !== undefined) {
		try {
			up =
				(
					await request(`${base}/v1/flows`, {
						headers: { authorization },
					})
				).status === 200;
		} catch {
			up = false;
		}
		if (!up) await new Promise((r) => setTimeout(r, 250));
	}
	checks.push({
		name: "engine answers authenticated /v1/flows",
		ok: up,
		detail: up ? "200" : "no answer within 60s",
	});

	if (up) {
		const shell = await request(`${base}/`);
		checks.push({
			name: "built UI is served without a credential",
			ok:
				shell.status === 200 &&
				shell.text.includes('<div id="root"') &&
				(shell.headers.get("content-security-policy") ?? "").includes(
					"default-src 'self'",
				),
			detail: `${shell.status} csp=${shell.headers.get("content-security-policy") === null ? "no" : "yes"}`,
		});
		// re2 + SQLite in one shot: a scope rule is a validated RE2 pattern.
		const scope = await request(`${base}/v1/scope`, {
			method: "POST",
			headers: { "content-type": "application/json", authorization },
			body: JSON.stringify({ kind: "include", host_regex: "^example\\.com$" }),
		});
		checks.push({
			name: "re2 + sqlite work (authenticated scope rule)",
			ok: scope.status === 201,
			detail: `${scope.status}`,
		});
		const tree = await request(`${base}/v1/sitemap`, {
			headers: { authorization },
		});
		checks.push({
			name: "sitemap endpoint answers with authentication",
			ok: tree.status === 200,
			detail: `${tree.status}`,
		});
	}
	server.kill();
	await new Promise((r) => setTimeout(r, 300));

	let pass = true;
	for (const check of checks) {
		if (!check.ok) pass = false;
		console.log(
			`  ${check.ok ? "PASS" : "FAIL"}  ${check.name}  (${check.detail})`,
		);
	}
	if (!pass) {
		console.log("\n--- engine output ---");
		console.log(output.slice(-4000));
		throw new Error("bundle verification failed");
	}
	console.log("\nBUNDLE VERIFY: PASS");
}
