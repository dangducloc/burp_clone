// Phase 2 Gate B: protocol semantics + real bc serve hook composition.
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sendRaw } from "../../engine/pipeline/sender.js";
import { addScopeRule, openDb } from "../../engine/store/repo.js";

const temp = mkdtempSync(join(tmpdir(), "bc-stage1-"));
const cleanups = [];
/** @param {() => Promise<void> | void} fn */
function cleanup(fn) {
	cleanups.push(fn);
}
function check(name, ok) {
	console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}`);
	if (!ok) throw new Error(name);
}
function freePort() {
	return new Promise((resolve) => {
		const server = new net.Server();
		server.listen(0, "127.0.0.1", () => {
			const port = server.address().port;
			server.close(() => resolve(port));
		});
	});
}
async function origin(handler) {
	const server = http.createServer(handler);
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	cleanup(
		() =>
			new Promise((resolve) => {
				server.closeAllConnections?.();
				server.close(() => resolve(undefined));
			}),
	);
	return server.address().port;
}
/** Raw TCP origin for exact HTTP/1.x framing checks. */
async function rawOrigin(handler) {
	const server = net.createServer((socket) => {
		socket.on("data", () => {
			handler(null, (response) => socket.write(response));
		});
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	cleanup(
		() =>
			new Promise((resolve) => {
				server.closeAllConnections?.();
				server.close(() => resolve(undefined));
			}),
	);
	return server.address().port;
}

function answer(res, body, status = 200, headers = {}) {
	res.writeHead(status, {
		"content-type": "text/plain",
		"content-length": Buffer.byteLength(body),
		...headers,
	});
	res.end(body);
}
async function api(base, credential, path, init = {}) {
	const { body, ...rest } = init;
	const res = await fetch(`${base}${path}`, {
		...rest,
		body: body === undefined ? undefined : JSON.stringify(body),
		headers: {
			authorization: `Bearer ${credential}`,
			...(init.body === undefined
				? {}
				: { "content-type": "application/json" }),
			...(init.headers ?? {}),
		},
	});
	return { status: res.status, json: await res.json().catch(() => null) };
}

async function protocolChecks() {
	const port = await rawOrigin((_req, res) => {
		res(
			"HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: keep-alive\r\n\r\nok",
		);
	});
	const db = openDb(":memory:");
	cleanup(() => db.close());
	addScopeRule(db, { kind: "include", hostRegex: ".*" });
	const raw = Buffer.from(
		`POST /x HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Length: 0\r\n\r\n`,
		"latin1",
	);
	const result = await sendRaw({ db, raw, timeoutMs: 2000 });
	check("interim 1xx is skipped before final response", result.status === 200);

	const headPort = await rawOrigin((_req, res) => {
		res(
			"HTTP/1.1 204 No Content\r\nContent-Length: 999\r\nConnection: keep-alive\r\n\r\n",
		);
	});
	const headResult = await sendRaw({
		db,
		raw: Buffer.from(
			`HEAD /empty HTTP/1.1\r\nHost: 127.0.0.1:${headPort}\r\n\r\n`,
			"latin1",
		),
		timeoutMs: 2000,
	});
	check(
		"HEAD/no-body response completes without close",
		headResult.status === 204,
	);

	const chunkPort = await rawOrigin((_req, res) => {
		res(
			"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: keep-alive\r\n\r\n4;ext=1\r\nWiki\r\n0\r\n\r\n",
		);
	});
	const chunkResult = await sendRaw({
		db,
		raw: Buffer.from(
			`GET /chunk HTTP/1.1\r\nHost: 127.0.0.1:${chunkPort}\r\n\r\n`,
			"latin1",
		),
		timeoutMs: 2000,
	});
	check("valid chunk extension completes", chunkResult.status === 200);
}

async function compositionChecks() {
	const seen = [];
	const hookPort = await origin((req, res) => {
		let body = "";
		req.on("data", (chunk) => {
			body += chunk;
		});
		req.on("end", () => {
			seen.push(JSON.parse(body));
			answer(res, "ok");
		});
	});
	const targetPort = await origin((_req, res) => answer(res, "ok"));
	const proxyPort = await freePort();
	const apiPort = await freePort();
	const oastPort = await freePort();
	const dbPath = join(temp, "proxy.sqlite");
	const child = spawn(
		process.execPath,
		[
			join(process.cwd(), "engine", "bin", "bc.js"),
			"serve",
			"--proxy-port",
			String(proxyPort),
			"--api-port",
			String(apiPort),
			"--oast-port",
			String(oastPort),
			"--db",
			dbPath,
		],
		{ cwd: temp, stdio: ["ignore", "pipe", "pipe"] },
	);
	cleanup(async () => {
		if (child.exitCode !== null || child.signalCode !== null) return;
		const exited = new Promise((resolve) => child.once("exit", resolve));
		child.kill();
		await exited;
	});
	let runtime;
	const deadline = Date.now() + 30_000;
	while (runtime === undefined && Date.now() < deadline) {
		try {
			runtime = JSON.parse(
				readFileSync(
					join(temp, "data", "runtime", `api-${apiPort}.json`),
					"utf8",
				),
			);
			if (runtime.pid !== child.pid) runtime = undefined;
		} catch {
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
	}
	check("bc serve publishes runtime credentials", runtime !== undefined);
	const base = `http://127.0.0.1:${apiPort}`;
	const credential = runtime.credential;
	for (const event of ["on_request", "on_response"]) {
		const created = await api(base, credential, "/v1/hooks", {
			method: "POST",
			body: {
				name: `${event}-watch`,
				event,
				url: `http://127.0.0.1:${hookPort}/hook`,
			},
		});
		check(
			`${event} hook is configured (${created.status}) ${JSON.stringify(created.json)}`,
			created.status === 201,
		);
	}
	const scope = await api(base, credential, "/v1/scope", {
		method: "POST",
		body: { kind: "include", host_regex: "^127\\.0\\.0\\.1$" },
	});
	check("scope allows the local target", scope.status === 201);
	const raw = `GET / HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\n\r\n`;
	const sent = await api(base, credential, "/v1/repeater/send", {
		method: "POST",
		body: { raw_b64: Buffer.from(raw, "latin1").toString("base64") },
	});
	check("Repeater works through bc serve", sent.status === 200);
	const macro = await api(base, credential, "/v1/macros", {
		method: "POST",
		body: {
			name: "stage1-macro",
			raw_b64: Buffer.from(raw, "latin1").toString("base64"),
		},
	});
	check("macro is created", macro.status === 201);
	const run = await api(
		base,
		credential,
		`/v1/macros/${macro.json.macro.id}/run`,
		{
			method: "POST",
		},
	);
	check("macro runs through bc serve", run.status === 200);
	const job = await api(base, credential, "/v1/intruder/jobs", {
		method: "POST",
		body: {
			raw_b64: Buffer.from(
				`GET /?q=§x§ HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\n\r\n`,
				"latin1",
			).toString("base64"),
			mode: "sniper",
			payload_sets: [{ type: "manual", values: ["one"] }],
		},
	});
	check("Intruder job is accepted", job.status === 201);
	const deadlineHooks = Date.now() + 5000;
	while (seen.length < 6 && Date.now() < deadlineHooks) {
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	const requestHooks = seen.filter((row) => row.event === "on_request").length;
	const responseHooks = seen.filter(
		(row) => row.event === "on_response",
	).length;
	check(
		"Repeater, macro and Intruder all fire request hooks",
		requestHooks >= 3,
	);
	check(
		"Repeater, macro and Intruder all fire response hooks",
		responseHooks >= 3,
	);
}

try {
	await protocolChecks();
	await compositionChecks();
	console.log("\nPHASE 2 GATE B: PASS");
} finally {
	for (const fn of cleanups.reverse()) await fn();
	rmSync(temp, {
		recursive: true,
		force: true,
		maxRetries: 5,
		retryDelay: 50,
	});
}
