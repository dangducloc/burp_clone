// Real-browser smoke test for the packaged UI. Usage:
//   node scripts/package-smoke-browser.mjs <bundleDir> <runDir>
// It boots the bundle, drives Chrome over raw CDP, and proves the packaged
// critical workflow: History -> Repeater response -> project save/load.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { basename, join, resolve } from "node:path";
import { connectCdp, waitForDevtoolsUrl } from "../engine/browser/cdp.js";
import {
	ensureChromeExecutable,
	launchBrowser,
	pickFreePort,
} from "../engine/browser/launcher.js";

const bundleDir = resolve(process.argv[2] ?? "");
const runDir = resolve(process.argv[3] ?? "");
if (!existsSync(join(bundleDir, "engine", "bin", "bc.js"))) {
	console.error(
		"usage: node scripts/package-smoke-browser.mjs <bundleDir> <runDir>",
	);
	process.exit(1);
}
mkdirSync(runDir, { recursive: true });
const downloadDir = join(runDir, "downloads");
mkdirSync(downloadDir, { recursive: true });

/** @returns {Promise<number>} */
function freePort() {
	return new Promise((done) => {
		const probe = net.createServer();
		probe.listen(0, "127.0.0.1", () => {
			const port = /** @type {import("node:net").AddressInfo} */ (
				probe.address()
			).port;
			probe.close(() => done(port));
		});
	});
}

/** @param {string} url @param {RequestInit} [init] */
async function request(url, init) {
	const res = await fetch(url, init);
	return { status: res.status, body: await res.text() };
}

async function startBundle() {
	const proxyPort = await freePort();
	const apiPort = await freePort();
	const oastPort = await freePort();
	const server = spawn(
		join(bundleDir, basename(process.execPath)),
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
	let runtime;
	for (let i = 0; i < 600; i++) {
		try {
			const candidate = JSON.parse(
				readFileSync(
					join(runDir, "data", "runtime", `api-${apiPort}.json`),
					"utf8",
				),
			);
			if (candidate.pid === server.pid) {
				runtime = candidate;
				break;
			}
		} catch {
			/* published after listen */
		}
		await new Promise((r) => setTimeout(r, 100));
	}
	if (runtime === undefined) {
		server.kill();
		throw new Error(
			`bundle did not publish runtime state\n${output.slice(-2000)}`,
		);
	}
	const authorization = `Bearer ${runtime.credential}`;
	for (let i = 0; i < 300; i++) {
		try {
			if (
				(
					await request(`${runtime.engineUrl}/v1/flows`, {
						headers: { authorization },
					})
				).status === 200
			)
				break;
		} catch {
			/* not listening yet */
		}
		await new Promise((r) => setTimeout(r, 100));
	}
	return { server, runtime, authorization, proxyPort };
}

/** @param {() => Promise<boolean>} check @param {number} [timeoutMs] */
async function waitFor(check, timeoutMs = 20000) {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		if (await check()) return;
		if (Date.now() > deadline) throw new Error("smoke wait timed out");
		await new Promise((r) => setTimeout(r, 150));
	}
}

/** @returns {Promise<import("node:http").Server>} */
function listenOrigin() {
	return new Promise((done, reject) => {
		const server = http.createServer((_req, res) => {
			res.writeHead(200, {
				"content-type": "text/plain",
				"content-length": 14,
			});
			res.end("smoke-response");
		});
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => done(server));
	});
}

const bundle = await startBundle();
const origin = await listenOrigin();
const originPort = /** @type {import("node:net").AddressInfo} */ (
	origin.address()
).port;
const fail = (err) => {
	bundle.server.kill();
	process.exitCode = 1;
	console.error(
		`BROWSER SMOKE: FAIL ${err instanceof Error ? err.message : String(err)}`,
	);
	if (err instanceof Error && err.stack !== undefined) console.error(err.stack);
};
try {
	const scoped = await request(`${bundle.runtime.engineUrl}/v1/scope`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			authorization: bundle.authorization,
		},
		body: JSON.stringify({ kind: "include", host_regex: "^127\\.0\\.0\\.1$" }),
	});
	if (scoped.status !== 201)
		throw new Error(
			`could not create smoke scope: ${scoped.status} ${scoped.body}`,
		);
	const raw = `GET /smoke HTTP/1.1\r\nHost: 127.0.0.1:${originPort}\r\nConnection: close\r\n\r\n`;
	const sent = await request(`${bundle.runtime.engineUrl}/v1/repeater/send`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			authorization: bundle.authorization,
		},
		body: JSON.stringify({
			raw_b64: Buffer.from(raw, "latin1").toString("base64"),
			port: originPort,
		}),
	});
	if (sent.status !== 200)
		throw new Error(`could not seed a flow: ${sent.status} ${sent.body}`);

	const debugPort = await pickFreePort();
	const { executablePath } = await ensureChromeExecutable({
		cacheDir: "data/browsers",
	});
	const browser = launchBrowser({
		executablePath,
		proxy: { port: bundle.proxyPort },
		spkiPin: "not-used-for-loopback-ui",
		debugPort,
		headless: true,
		profileDir: join(runDir, "chrome-profile"),
		extraArgs: ["--disable-gpu", "--no-sandbox"],
	});
	const connection = await connectCdp(await waitForDevtoolsUrl(debugPort));
	try {
		const { targetInfos } = await connection.send("Target.getTargets");
		const page = targetInfos?.find((target) => target.type === "page");
		if (page === undefined) throw new Error("Chrome exposed no page target");
		const { sessionId } = await connection.send("Target.attachToTarget", {
			targetId: page.targetId,
			flatten: true,
		});
		await connection.send("Page.enable", {}, sessionId);
		await connection.send("Runtime.enable", {}, sessionId);
		await connection.send("Browser.setDownloadBehavior", {
			behavior: "allow",
			downloadPath: downloadDir,
		});
		await connection.send(
			"Page.navigate",
			{
				url: `${bundle.runtime.engineUrl}/#bootstrap=${encodeURIComponent(bundle.runtime.bootstrapSecret)}`,
			},
			sessionId,
		);
		/** @param {string} expression */
		const evaluate = async (expression) => {
			const out = await connection.send(
				"Runtime.evaluate",
				{ expression, returnByValue: true, awaitPromise: true },
				sessionId,
				15000,
			);
			if (out.exceptionDetails !== undefined)
				throw new Error(out.exceptionDetails.text ?? "page evaluation failed");
			return out.result?.value;
		};
		await waitFor(
			async () =>
				await evaluate(
					"document.readyState === 'complete' && document.querySelector('.flow-row') !== null",
				),
		);
		// Chrome emits its own favicon flow; select the seeded /smoke flow, not
		// simply the newest row.
		await evaluate(
			"[...document.querySelectorAll('.flow-row')].find((row) => row.textContent.includes('/smoke'))?.click()",
		);
		await waitFor(
			async () =>
				await evaluate(
					"[...document.querySelectorAll('button')].some((b) => b.textContent.trim() === '+ Repeater')",
				),
		);
		await evaluate(
			"[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '+ Repeater')?.click()",
		);
		await new Promise((r) => setTimeout(r, 1000));
		await waitFor(
			async () =>
				await evaluate(
					"window.location.pathname === '/repeater' && (document.body.innerText.includes('smoke-response') || document.querySelector('.rep-code-scroll')?.textContent.includes('smoke-response') === true)",
				),
		);
		await evaluate("document.querySelector('a[download]')?.click()");
		let snapshotPath;
		await waitFor(() => {
			const files = readdirSync(downloadDir).filter((name) =>
				name.endsWith(".sqlite"),
			);
			if (files.length === 0) return false;
			snapshotPath = join(downloadDir, files[0]);
			return existsSync(snapshotPath);
		});
		await waitFor(
			async () =>
				await evaluate("document.querySelector('input[type=file]') !== null"),
		);
		const documentNode = await connection.send(
			"DOM.getDocument",
			{},
			sessionId,
		);
		const nodes = await connection.send(
			"DOM.querySelectorAll",
			{ nodeId: documentNode.root.nodeId, selector: "input[type=file]" },
			sessionId,
		);
		if (nodes.nodeIds.length === 0)
			throw new Error("packaged UI has no project import input");
		await connection.send(
			"DOM.setFileInputFiles",
			{ files: [snapshotPath], nodeId: nodes.nodeIds[0] },
			sessionId,
		);
		await waitFor(
			async () =>
				await evaluate(
					"(() => { const notice = document.querySelector('.noticebar')?.textContent ?? ''; return notice.includes('imported') && notice.includes('flow(s)'); })()",
				),
		);
		console.log(
			"BROWSER SMOKE: PASS (history -> repeater response -> project save/load)",
		);
	} finally {
		connection.close();
		browser.close();
		browser.process.kill("SIGKILL");
		// A crashed renderer can keep the launcher promise pending; never let
		// the smoke harness hang behind a dead browser.
		await Promise.race([
			browser.done.catch(() => {}),
			new Promise((resolve) => setTimeout(resolve, 5000)),
		]);
	}
} catch (err) {
	fail(err);
} finally {
	bundle.server.kill();
	await new Promise((r) => setTimeout(r, 500));
	origin.closeAllConnections?.();
	await new Promise((r) => setTimeout(r, 100));
	origin.close();
}
