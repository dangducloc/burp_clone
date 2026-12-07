// The code-mode sandbox process (spawned by ./runtime.js in the parent).
//
// This process owns no engine state: no database, no sockets, no filesystem.
// It is spawned with `--permission` (Node's permission model denies fs,
// child processes and worker threads at the process level, so even an escaped
// script cannot read the project) and `--disallow-code-generation-from-strings`
// (eval/new Function throw, which closes the classic vm-escape trick of
// reaching the host realm through `(function(){}).constructor`).
//
// Protocol — newline-delimited JSON on stdin/stdout, the same transport shape
// as the MCP stdio server; diagnostics go to stderr:
//   parent → child: {"type":"start","code":"…","timeout_ms":N}   (first line)
//                   {"type":"ret","id":N,"ok":true,"data":…}
//   child → parent: {"type":"log","text":"…"}
//                   {"type":"call","id":N,"tool":"…","args":{…}}
//                   {"type":"done","ok":true,"value":…}
//                   {"type":"done","ok":false,"error":"…"}
//
// The sandbox global `bc` is a Proxy: any bc.<tool>(args) becomes a `call`
// message whose reply resolves the promise. It never throws on tool-level
// failure — a pentest loop wants to branch on failures, not unwind.
import { Buffer } from "node:buffer";
import { createInterface } from "node:readline";
import vm from "node:vm";

let nextId = 1;
/** @type {Map<number, { resolve: (r: unknown) => void }>} */
const pending = new Map();

/**
 * @param {unknown} msg
 */
function send(msg) {
	process.stdout.write(`${JSON.stringify(msg)}\n`);
}

/**
 * JSON for the console bridge — values from the script realm stringify fine;
 * circular or hostile structures degrade to a placeholder instead of a crash.
 * @param {unknown} value
 */
function stringify(value) {
	if (typeof value === "string") return value;
	try {
		return JSON.stringify(value) ?? String(value);
	} catch {
		return "[unserializable]";
	}
}

/**
 * @param {...unknown} parts
 * @returns {string}
 */
const logLine = (...parts) => parts.map(stringify).join(" ");

const sandboxConsole = {
	/** @param {...unknown} parts */
	log: (...parts) => send({ type: "log", text: logLine(...parts) }),
	/** @param {...unknown} parts */
	info: (...parts) => send({ type: "log", text: logLine(...parts) }),
	/** @param {...unknown} parts */
	warn: (...parts) => send({ type: "log", text: logLine(...parts) }),
	/** @param {...unknown} parts */
	error: (...parts) => send({ type: "log", text: logLine(...parts) }),
};

// The ECMAScript builtins (Object, JSON, Math, Promise…) come with the new
// realm; URL/Buffer/TextEncoder are host globals and must be injected.
// codeGeneration.strings: false disables eval/new Function *inside* this
// realm — the process-level flag does not propagate to a fresh context, and
// this closes the `(function(){}).constructor` escape into the host realm.
const context = vm.createContext(
	{
		bc: new Proxy(
			{},
			{
				/**
				 * @param {string | symbol} prop
				 */
				get(_target, prop) {
					// `then` must stay absent: a thenable `bc` would corrupt await
					if (
						typeof prop !== "string" ||
						prop === "then" ||
						prop === "catch" ||
						prop === "finally"
					) {
						return undefined;
					}
					/**
					 * @param {unknown} [args]
					 */
					return (args) =>
						new Promise((resolve) => {
							const id = nextId++;
							pending.set(id, { resolve });
							send({ type: "call", id, tool: prop, args: args ?? {} });
						});
				},
			},
		),
		console: sandboxConsole,
		Buffer,
		URL,
		URLSearchParams,
		TextEncoder,
		TextDecoder,
	},
	{ codeGeneration: { strings: false, wasm: false } },
);

/**
 * @param {{ code: string, timeout_ms: number }} msg
 */
async function run(msg) {
	const script = `(async () => {\n${msg.code}\n})()`;
	try {
		// the vm timeout bounds *synchronous* spinning; async runs are bounded
		// by the parent's wall-clock kill
		const value = await vm.runInContext(script, context, {
			timeout: msg.timeout_ms,
			displayErrors: true,
		});
		send({ type: "done", ok: true, value: value === undefined ? null : value });
	} catch (err) {
		send({
			type: "done",
			ok: false,
			error: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
		});
	} finally {
		// the done line must leave the pipe buffer before exit truncates it
		process.stdout.write("", () => process.exit(0));
	}
}

const rl = createInterface({ input: process.stdin });
let started = false;
rl.on("line", (line) => {
	/** @type {{ type?: string, id?: number, tool?: string, args?: unknown, ok?: boolean, data?: unknown, error?: string, code?: string, timeout_ms?: number }} */
	let msg;
	try {
		msg = JSON.parse(line);
	} catch {
		return;
	}
	if (!started && msg.type === "start" && typeof msg.code === "string") {
		started = true;
		void run({
			code: msg.code,
			timeout_ms: typeof msg.timeout_ms === "number" ? msg.timeout_ms : 30000,
		});
		return;
	}
	if (msg.type === "ret" && typeof msg.id === "number") {
		const waiter = pending.get(msg.id);
		if (waiter === undefined) return;
		pending.delete(msg.id);
		waiter.resolve(
			msg.ok === true
				? { ok: true, data: msg.data }
				: { ok: false, error: msg.error ?? "tool failed" },
		);
	}
});
// a dead parent must not leave an orphan spinning
rl.on("close", () => process.exit(2));
