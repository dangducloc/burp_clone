import {
	cookieHeaderFor,
	createCookieJar,
	storeFromResponse,
	withCookieHeader,
} from "./cookies.js";
import { resolveExecutionContext } from "./execution.js";
import { DEFAULT_MAX_REDIRECTS, nextHop } from "./redirect.js";
import { AbortedError } from "./send_errors.js";
import { sendOne } from "./send_one.js";

/**
 * The shared sender (M6): every tool-initiated request (Repeater,
 * Intruder, the MCP tools) goes through here. Two duties:
 *
 *  1. ADR-9 tier 2 — the target MUST be in scope. The sender refuses to
 *     open a connection otherwise, no matter what the caller asked for.
 *     Safety lives in the engine, not in the caller (ADR-7).
 *  2. ADR-2 — bytes are the source of truth. The request is parsed leniently
 *     only to route it (target, framing); the wire bytes are the user's
 *     bytes, so malformed requests still reach the origin intact.
 *
 * Each send is recorded as a flow (`source = "repeater"` today) and emitted
 * over the WS bus, so History and the UI update live.
 *
 * The pieces live in siblings to stay under the 400-line rule: the error
 * types in ./send_errors.js, socket I/O in ./send_io.js, redirect handling in
 * ./redirect.js and the single routed send in ./send_one.js. Everything is
 * re-exported here, so `import … from "./pipeline/sender.js"` is unchanged —
 * and this module stays the one documented send path (one sender, no second).
 */

export * from "./send_errors.js";
export { sendOne } from "./send_one.js";

/**
 * Sends one request (optionally following redirects, each hop recorded as
 * its own flow linked via parent_flow_id). Scope is re-checked per hop — a
 * redirect to an out-of-scope host is blocked exactly like a direct send.
 *
 * The caller's scheme/port hints (e.g. a captured flow's https:443) apply to
 * the first hop; each redirect hop is routed from its Location header —
 * scheme and port included — and re-checked against scope like a direct
 * send. A redirect loop (the same method+target visited twice) stops the
 * chain instead of burning the remaining hop budget.
 *
 * With `cookieJar`, a per-send jar seeds from the request's own Cookie
 * header, absorbs every hop's Set-Cookie, and rebuilds the Cookie header
 * for each following hop (RFC 6265 match) — hop 1's bytes are never touched.
 * @param {object} opts
 * @param {import("better-sqlite3").Database} opts.db
 * @param {Buffer} opts.raw
 * @param {import("../store/blobs.js").BlobStore | null} [opts.blobStore]
 * @param {string} [opts.source]
 * @param {boolean} [opts.followRedirects]
 * @param {boolean} [opts.cookieJar]
 * @param {number} [opts.maxRedirects]
 * @param {number} [opts.timeoutMs]
 * @param {AbortSignal} [opts.signal] - aborts the send (and any follow-up hop)
 * @param {import("./execution.js").ExecutionContext} [opts.execution] -
 *   engine-owned actor/run/budget/cancellation context
 * @param {"http" | "https"} [opts.scheme] - first-hop scheme hint; the
 *   request's own bytes win when they state a scheme
 * @param {number} [opts.port] - first-hop port hint, used only when the
 *   request does not state a port itself
 * @param {import("./hooks.js").HookRegistry} [opts.hooks] - observe-only
 *   hooks fired for this send as well (M12)
 * @returns {Promise<{ flowId: number, status: number | null, resRaw: Buffer, hops: number[],
 *   target: { scheme: "http" | "https", host: string, port: number, path: string } }>}
 *   `target` is where the final hop actually went — the resolved origin the
 *   caller's hints (or the request's own absolute-form bytes) produced
 */
export async function sendRaw(opts) {
	const source = opts.source ?? "repeater";
	const execution = resolveExecutionContext(opts.execution, source);
	const signal = opts.signal ?? execution.signal;
	let raw = opts.raw;
	let parentFlowId = null;
	/** @type {number[]} */
	const hops = [];
	/** @type {Set<string>} */
	const seenHops = new Set();
	/** @type {{ scheme: "http" | "https" | undefined, port: number | undefined }} */
	let hopHints = { scheme: opts.scheme, port: opts.port };
	/** @type {import("./cookies.js").CookieJar | null} */
	let jar = null;
	/** @type {{ flowId: number, status: number | null, resRaw: Buffer,
	 *   routed: { scheme: "http" | "https", host: string, port: number, path: string } }} */
	let last = {
		flowId: 0,
		status: null,
		resRaw: Buffer.alloc(0),
		// real value lands with the first hop; never read before that
		routed: { scheme: "http", host: "", port: 0, path: "/" },
	};

	for (let i = 0; i <= (opts.maxRedirects ?? DEFAULT_MAX_REDIRECTS); i++) {
		if (signal?.aborted) {
			throw new AbortedError();
		}
		last = await sendOne({
			db: opts.db,
			blobStore: opts.blobStore,
			raw,
			source,
			parentFlowId,
			signal,
			execution,
			timeoutMs: opts.timeoutMs,
			...(opts.hooks !== undefined ? { hooks: opts.hooks } : {}),
			// hop 1: the caller's hints (a captured flow's scheme/port); later
			// hops: routed from the Location header by ./redirect.js
			scheme: hopHints.scheme,
			port: hopHints.port,
		});
		hops.push(last.flowId);
		if (!(opts.followRedirects ?? false)) break;
		// seed the jar from hop 1's own Cookie header before it is replaced
		if (opts.cookieJar === true && jar === null) {
			jar = createCookieJar(raw, last.routed);
		}
		// the redirect decision (status, Location, next-hop bytes + routing)
		// lives in ./redirect.js; null means "not a followable redirect"
		const next = nextHop(raw, last, last.routed);
		if (next === null) break;
		if (seenHops.has(next.key)) break; // loop — stop, don't re-send
		seenHops.add(next.key);
		raw = next.raw;
		if (jar !== null) {
			// this hop's Set-Cookie applies to the next one; the jar replaces
			// whatever Cookie header the built request inherited
			storeFromResponse(jar, last.resRaw, last.routed);
			raw = withCookieHeader(
				raw,
				cookieHeaderFor(jar, {
					host: next.host,
					path: next.path,
					scheme: next.scheme,
				}),
			);
		}
		hopHints = { scheme: next.scheme, port: next.port };
		parentFlowId = last.flowId;
	}
	return {
		flowId: last.flowId,
		status: last.status,
		resRaw: last.resRaw,
		hops,
		target: {
			scheme: last.routed.scheme,
			host: last.routed.host,
			port: last.routed.port,
			path: last.routed.path,
		},
	};
}
