// OAST verification (post-MVP backlog, re-runnable).
//
// Starts the out-of-band listener in-process, hands out a payload URL, and
// plays the part of a target that fetched it:
//
//   1. a payload URL is well formed and unique
//   2. a callback is recorded with method, path, headers and body
//   3. the reply is inert — a fixed body, nothing reflected
//   4. an unknown token is recorded too (an orphan callback is still evidence)
//   5. bodies are capped and the true length is kept
//   6. the REST surface hands out payloads and returns the callbacks
//   7. BC_OAST_BASE_URL is honoured (the docker/remote case)
//
// Usage: node docs/demos/oast-verify.mjs

import { openDb } from "../../engine/store/repo.js";
import { OastManager } from "../../engine/tools/oast/manager.js";
import {
	OAST_RESPONSE_BODY,
	startOastServer,
} from "../../engine/tools/oast/server.js";
import { createApiTestApp } from "../../tests/helpers/api.js";

/** @type {Array<[string, boolean, string]>} */
const results = [];
let pass = true;

/**
 * @param {string} name
 * @param {boolean} ok
 * @param {string} detail
 */
function check(name, ok, detail) {
	if (!ok) pass = false;
	results.push([name, ok, detail]);
}

const db = openDb(":memory:");
const manager = new OastManager({ db, port: 0 });
const listener = await startOastServer({ manager, port: 0, maxBodyBytes: 64 });
manager.setPort(listener.port);
const base = `http://127.0.0.1:${listener.port}`;
console.log(`oast listener on ${manager.baseUrl}\n`);

// 1. payload URLs
const payload = manager.createPayload({ note: "blind SSRF probe" });
const second = manager.createPayload();
check(
	"a payload URL is well formed and unique",
	/^http:\/\/127\.0\.0\.1:\d+\/bc[0-9a-f]{16}$/.test(payload.url) &&
		payload.token !== second.token,
	`${payload.url} (note: ${payload.note})`,
);

// 2/3. a callback, and the reply
const reply = await fetch(`${base}/${payload.token}/probe.png?x=1`, {
	method: "POST",
	headers: { "user-agent": "pretend-target/1.0", "x-oast": "yes" },
	body: "the target fetched the payload",
});
const replyText = await reply.text();
const interactions = manager.listInteractions();
const first = interactions[0];
check(
	"the callback is recorded with method, path, headers and body",
	first?.token === payload.token &&
		first.method === "POST" &&
		first.path === `/${payload.token}/probe.png?x=1` &&
		first.body?.toString("utf8") === "the target fetched the payload" &&
		JSON.parse(first.headers).some(
			(/** @type {{ name: string }} */ h) => h.name.toLowerCase() === "x-oast",
		),
	`${first?.method} ${first?.path} from ${first?.remote_addr}`,
);
check(
	"the reply is inert: fixed body, nothing reflected",
	replyText === OAST_RESPONSE_BODY &&
		!replyText.includes(payload.token) &&
		(reply.headers.get("content-type") ?? "").includes("text/plain"),
	`${reply.status} "burpclone-oast", token not echoed`,
);

// 4. unknown token
await fetch(`${base}/bcnotmine`);
const orphan = manager.listInteractions()[0];
check(
	"an unknown token is recorded as an orphan callback",
	orphan?.token === "bcnotmine" && orphan.token_id === null,
	`token=${orphan?.token} token_id=${String(orphan?.token_id)}`,
);

// 5. body cap
const big = "A".repeat(200);
await fetch(`${base}/${second.token}`, { method: "POST", body: big });
const capped = manager.listInteractions().find((i) => i.token === second.token);
check(
	"a long body is capped, and its true length is kept",
	capped?.body?.length === 64 &&
		capped.body_len === big.length &&
		capped.truncated === 1,
	`stored=${capped?.body?.length}B of ${capped?.body_len}B truncated=${capped?.truncated}`,
);

// 6. REST surface
const app = createApiTestApp({ db, oast: manager });
await app.ready();
const created = await app.inject({
	method: "POST",
	url: "/v1/oast/payloads",
	payload: { note: "via REST" },
});
const restToken = created.json().payload.token;
await fetch(`${base}/${restToken}`);
const listed = await app.inject({
	method: "GET",
	url: `/v1/oast/interactions?token=${restToken}`,
});
check(
	"the REST surface hands out payloads and returns the callbacks",
	created.statusCode === 201 &&
		listed.json().total === 1 &&
		listed.json().interactions[0].known === true,
	`POST -> ${created.statusCode}, GET -> ${listed.json().total} callback(s)`,
);
const cleared = await app.inject({
	method: "DELETE",
	url: "/v1/oast/interactions",
});
check(
	"callbacks can be cleared without losing payloads",
	// payload + orphan + capped + the REST one
	cleared.json().cleared === 4 && manager.listPayloads().length === 3,
	`cleared=${cleared.json().cleared} payloads=${manager.listPayloads().length}`,
);
await app.close();

// 7. base URL override
const dockerManager = new OastManager({
	db,
	port: 8085,
	baseUrl: "http://host.docker.internal:8085",
});
check(
	"an explicit base URL is honoured (docker / remote targets)",
	dockerManager
		.createPayload()
		.url.startsWith("http://host.docker.internal:8085/bc"),
	dockerManager.baseUrl,
);

console.log("oast verification\n");
for (const [name, ok, detail] of results) {
	console.log(`  ${ok ? "PASS" : "FAIL"}  ${name.padEnd(52)} ${detail}`);
}
console.log(
	`\n  result: ${pass ? "PASS — OAST criteria met" : "FAIL"}\n  note: a callback only proves the far side fetched the URL — on a local\n  setup only targets that can reach the listener will be seen.\n`,
);

await listener.close();
process.exit(pass ? 0 : 1);
