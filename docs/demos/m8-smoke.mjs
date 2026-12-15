// M8 smoke: one command that verifies the live chatbot end-to-end against a
// RUNNING engine (no vitest, no build): session create → real LLM question
// (streamed SSE, tools + audit) → persisted transcript → audit entries →
// cleanup. Exit 0 = pass.
//
//   node docs/demos/m8-smoke.mjs                    # engine on :8081
//   BC_API_BASE=http://127.0.0.1:9081 node docs/demos/m8-smoke.mjs
//
// It needs a configured provider (GET /v1/chat/provider). When it reports
// the stale-code error below, restart the engine (Ctrl+C, pnpm start).
import { readFileSync } from "node:fs";
import { join } from "node:path";

const base = process.env.BC_API_BASE ?? "http://127.0.0.1:8081";
const apiPort = Number(new URL(base).port || 8081);
let credential = process.env.BC_API_TOKEN;
if (credential === undefined) {
	try {
		const runtime = JSON.parse(
			readFileSync(join("data", "runtime", `api-${apiPort}.json`), "utf8"),
		);
		credential = runtime.credential;
	} catch {
		credential = undefined;
	}
}
const authorization =
	credential === undefined ? {} : { authorization: `Bearer ${credential}` };

/** @param {string} path @param {{ method?: string, body?: unknown }} [opts] */
async function call(path, opts = {}) {
	const res = await fetch(`${base}${path}`, {
		method: opts.method ?? "GET",
		headers: {
			...authorization,
			...(opts.body === undefined
				? {}
				: { "content-type": "application/json" }),
		},
		body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
	});
	const text = await res.text();
	let json = null;
	try {
		json = JSON.parse(text);
	} catch {
		// non-JSON (should not happen on /v1/chat/*)
	}
	return { status: res.status, json, text };
}

/** @param {string} raw @returns {{ ev: string, data: any }[]} */
function parseSse(raw) {
	const events = [];
	for (const block of raw.split("\n\n")) {
		if (block.trim() === "") continue;
		const lines = block.split("\n");
		const ev = lines.find((l) => l.startsWith("event: "))?.slice(7) ?? "";
		const data = lines.find((l) => l.startsWith("data: "))?.slice(6) ?? "";
		try {
			events.push({ ev, data: data === "" ? null : JSON.parse(data) });
		} catch {
			events.push({ ev, data: null, raw: data.slice(0, 60) });
		}
	}
	return events;
}

/** @param {string} name @param {boolean} ok @param {string} [detail] */
function check(name, ok, detail = "") {
	console.log(
		`  ${ok ? "PASS" : "FAIL"}  ${name}${detail === "" ? "" : ` — ${detail}`}`,
	);
	if (!ok) process.exitCode = 1;
}

// 0. provider configured?
const provider = await call("/v1/chat/provider");
if (provider.status !== 200 || provider.json?.configured !== true) {
	console.error(
		`smoke: no provider configured (${provider.status} ${provider.text.slice(0, 80)})`,
	);
	console.error(
		"set BC_LLM_PROVIDER + NVIDIA_API_KEY (or =local + BC_LOCAL_MODEL) in .env, restart, re-run",
	);
	process.exit(2);
}
console.log(`smoke: ${base} · ${provider.json.id}/${provider.json.model}\n`);

// 1. session create
const created = await call("/v1/chat/sessions", {
	method: "POST",
	body: { title: "m8-smoke" },
});
check("POST /v1/chat/sessions -> 201", created.status === 201);
const session = created.json?.session;
if (session === undefined) process.exit(1);

// 2. real streamed question (S1 eval question #5 — tools: search_history)
const sent = await call(`/v1/chat/sessions/${session.id}/messages`, {
	method: "POST",
	body: {
		content:
			"List the hosts and ports present in the recorded traffic, and cite one flow id per host.",
	},
});
check("POST messages -> 200 (SSE)", sent.status === 200);
const events = parseSse(sent.text);
const names = events.map((e) => e.ev);
const toolCalls = events.filter((e) => e.ev === "tool-call");
const deltas = events.filter((e) => e.ev === "delta");
const done = events.find((e) => e.ev === "done")?.data;
const errors = events.filter((e) => e.ev === "error");
check(
	"stream starts (start, round)",
	names[0] === "start" && names[1] === "round",
	names.slice(0, 3).join(" → "),
);
check(
	"no error events",
	errors.length === 0,
	errors.map((e) => e.data?.message ?? e.raw).join("; "),
);
check(
	"agent used a tool",
	toolCalls.length > 0,
	`${toolCalls.length} call(s): ${toolCalls.map((t) => t.data?.name).join(", ")}`,
);
check(
	"tool results size-capped",
	events
		.filter((e) => e.ev === "tool-result")
		.every((e) => (e.data?.bytes ?? 0) <= 20000),
);
check("done with usage", done !== null && done?.usage !== undefined);
const answer = deltas.map((e) => e.data.text).join("");
check("answer non-empty", answer.trim() !== "", answer.slice(0, 120));
if (
	errors.some((e) =>
		String(e.data?.message).includes("System messages are not allowed"),
	)
) {
	console.error(
		"\n> stale engine code: restart the engine (Ctrl+C, then pnpm start) and re-run this script.",
	);
}

// 3. transcript persisted
const fetched = await call(`/v1/chat/sessions/${session.id}`);
const messages = fetched.json?.messages ?? [];
check(
	"transcript persisted (user + assistant)",
	messages.length === 2 &&
		messages[0].role === "user" &&
		messages[1].role === "assistant",
	`${messages.length} message(s)`,
);
check(
	"assistant message carries tool calls",
	(messages[1]?.tool_calls?.length ?? 0) > 0,
);

// 4. audit trail
const audit = await call("/v1/audit?limit=20");
const entries = audit.json?.entries ?? [];
const chatTool = entries.find((e) => e.action === "chat-tool");
check("audit_log has chat-tool entries", chatTool !== undefined);
check("chat-tool actor is agent", chatTool?.actor === "agent");

// 5. cleanup
const del = await call(`/v1/chat/sessions/${session.id}`, { method: "DELETE" });
check("DELETE session -> 200", del.status === 200);

const failed = process.exitCode === 1;
console.log(failed ? "\nsmoke: FAIL" : "\nsmoke: ALL PASS");
process.exit(failed ? 1 : 0);
