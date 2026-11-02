import { emitHookEvent } from "../store/bus.js";
import { addHook, deleteHook, listHooks, updateHook } from "../store/repo.js";

/**
 * Hooks (M12): user-configured observers on the proxy pipeline.
 *
 * Execution model (deliberately minimal, ADR-7 aligned):
 * - `on_request` fires **after Match & Replace and before the request leaves
 *   the proxy**; `on_response` fires after response M&R, before delivery.
 *   Both dispatch synchronously on the pipeline path — a hook that arrives
 *   after the origin already answered is useless for observation.
 * - Hooks are **observe-only**. They never mutate or delay traffic —
 *   modifying traffic is what Match & Replace rules do, and mixing the two
 *   would make pipeline behaviour hard to reason about.
 * - A hook POSTs a JSON snapshot to a user-configured webhook URL
 *   (fire-and-forget, bounded by timeout + maxBytes) and is mirrored on the
 *   store bus (`hook` event) so the UI/WS stream sees it too.
 * - The configuration lives in the database (`hook` table), so it survives a
 *   restart and the API and the proxy always agree on it.
 * - Webhook failures are logged as conn events; they never break the proxied
 *   exchange.
 *
 * Secrets: `redact_secrets` defaults to **on** — `Authorization`, `Cookie`,
 * `Set-Cookie` and friends are replaced with `[redacted]` in the payload.
 * A hook that must see raw credentials has to opt in explicitly.
 *
 * @typedef {Object} HookConfig
 * @property {number} [id]
 * @property {string} name
 * @property {"on_request" | "on_response"} event
 * @property {string} url - webhook target (http/https)
 * @property {boolean} [includeBody] - include the body (base64) in the payload
 * @property {boolean} [redactSecrets] - redact credential headers, default true
 * @property {number} [maxBytes] - per-side byte cap, default 65536
 * @property {number} [timeoutMs] - default 3000
 * @property {boolean} [enabled] - default true
 */

/**
 * @typedef {Object} HookPayloadContext
 * @property {number | null} flowId - null while the flow row is still queued
 * @property {string} [exchangeId] - stable id joining request/response events
 * @property {"http" | "https"} scheme
 * @property {string} host
 * @property {number} port
 * @property {string} method
 * @property {string} target
 * @property {number | null} [status]
 * @property {Buffer} reqHead
 * @property {Buffer} [resHead]
 * @property {Buffer} [reqBody]
 * @property {Buffer} [resBody]
 */

/** Headers whose value is a credential and is redacted by default. */
const SECRET_HEADERS = new Set([
	"authorization",
	"proxy-authorization",
	"cookie",
	"set-cookie",
	"x-api-key",
	"x-auth-token",
	"x-csrf-token",
]);

/**
 * @param {string} url
 * @returns {boolean}
 */
export function isValidHookUrl(url) {
	try {
		const parsed = new URL(url);
		return parsed.protocol === "http:" || parsed.protocol === "https:";
	} catch {
		return false;
	}
}

/**
 * Caps a buffer per the hook's maxBytes setting.
 * @param {Buffer} buf
 * @param {number} max
 */
function cappedB64(buf, max) {
	return buf.subarray(0, max).toString("base64");
}

/**
 * Replaces credential header values with `[redacted]`, keeping every other
 * byte of the head as it was on the wire.
 * @param {Buffer} head
 * @returns {Buffer}
 */
export function redactHead(head) {
	if (head.length === 0) return head;
	const text = head.toString("latin1");
	const lines = text.split("\r\n");
	/** @type {string[]} */
	const out = [];
	for (const line of lines) {
		const colon = line.indexOf(":");
		if (colon > 0) {
			const name = line.slice(0, colon).trim().toLowerCase();
			if (SECRET_HEADERS.has(name)) {
				out.push(`${line.slice(0, colon)}: [redacted]`);
				continue;
			}
		}
		out.push(line);
	}
	return Buffer.from(out.join("\r\n"), "latin1");
}

export class HookRegistry {
	/**
	 * @param {{ db: import("better-sqlite3").Database }} opts
	 */
	constructor(opts) {
		this.db = opts.db;
	}

	/**
	 * @param {HookConfig} config
	 */
	add(config) {
		const row = addHook(this.db, {
			name: config.name,
			event: config.event,
			url: config.url,
			...(config.includeBody !== undefined
				? { includeBody: config.includeBody }
				: {}),
			...(config.redactSecrets !== undefined
				? { redactSecrets: config.redactSecrets }
				: {}),
			...(config.maxBytes !== undefined ? { maxBytes: config.maxBytes } : {}),
			...(config.timeoutMs !== undefined
				? { timeoutMs: config.timeoutMs }
				: {}),
			...(config.enabled !== undefined ? { enabled: config.enabled } : {}),
		});
		return this.serialize(row);
	}

	/**
	 * @param {number} id
	 * @param {Partial<HookConfig>} patch
	 */
	update(id, patch) {
		const row = updateHook(this.db, id, {
			...(patch.name !== undefined ? { name: patch.name } : {}),
			...(patch.event !== undefined ? { event: patch.event } : {}),
			...(patch.url !== undefined ? { url: patch.url } : {}),
			...(patch.includeBody !== undefined
				? { includeBody: patch.includeBody }
				: {}),
			...(patch.redactSecrets !== undefined
				? { redactSecrets: patch.redactSecrets }
				: {}),
			...(patch.maxBytes !== undefined ? { maxBytes: patch.maxBytes } : {}),
			...(patch.timeoutMs !== undefined ? { timeoutMs: patch.timeoutMs } : {}),
			...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
		});
		return row === undefined ? undefined : this.serialize(row);
	}

	/** @param {number} id */
	remove(id) {
		return deleteHook(this.db, id);
	}

	list() {
		return listHooks(this.db).map((row) => this.serialize(row));
	}

	/**
	 * @param {import("../store/repo.js").HookRow} row
	 */
	serialize(row) {
		return {
			id: row.id,
			name: row.name,
			event: row.event,
			url: row.url,
			includeBody: row.include_body === 1,
			redactSecrets: row.redact_secrets === 1,
			maxBytes: row.max_bytes,
			timeoutMs: row.timeout_ms,
			enabled: row.enabled === 1,
		};
	}

	/**
	 * Fires every enabled hook bound to `event`. Fire-and-forget: returns
	 * immediately, webhook results land on the bus / conn events.
	 * @param {"on_request" | "on_response"} event
	 * @param {HookPayloadContext} ctx
	 * @param {(kind: string, detail: string, host: string | null, port: number | null) => void} [connEvent]
	 */
	dispatch(event, ctx, connEvent) {
		const hooks = listHooks(this.db).filter(
			(row) => row.enabled === 1 && row.event === event,
		);
		if (hooks.length === 0) return;
		/** @type {Record<string, unknown>} */
		const base = {
			event,
			flow_id: ctx.flowId,
			...(ctx.exchangeId !== undefined ? { exchange_id: ctx.exchangeId } : {}),
			scheme: ctx.scheme,
			host: ctx.host,
			port: ctx.port,
			method: ctx.method,
			target: ctx.target,
			...(ctx.status !== undefined && ctx.status !== null
				? { status: ctx.status }
				: {}),
		};
		for (const row of hooks) {
			const maxBytes = row.max_bytes;
			const redact = row.redact_secrets === 1;
			const reqHead = redact ? redactHead(ctx.reqHead) : ctx.reqHead;
			const resHead =
				ctx.resHead === undefined
					? undefined
					: redact
						? redactHead(ctx.resHead)
						: ctx.resHead;
			const payload = {
				...base,
				hook: { id: row.id, name: row.name },
				// heads are also capped so a 64 KiB head never defeats maxBytes
				req_head_b64: cappedB64(reqHead, maxBytes),
				...(resHead !== undefined
					? { res_head_b64: cappedB64(resHead, maxBytes) }
					: {}),
				...(row.include_body === 1
					? {
							req_body_b64: cappedB64(ctx.reqBody ?? Buffer.alloc(0), maxBytes),
							res_body_b64: cappedB64(ctx.resBody ?? Buffer.alloc(0), maxBytes),
						}
					: {}),
			};
			emitHookEvent({ hook_id: row.id, hook_name: row.name, ...payload });
			// webhook POST — bounded, never awaited by the proxy pipeline
			this.post(row, payload, ctx, connEvent);
		}
	}

	/**
	 * @param {import("../store/repo.js").HookRow} row
	 * @param {Record<string, unknown>} payload
	 * @param {HookPayloadContext} ctx
	 * @param {(kind: string, detail: string, host: string | null, port: number | null) => void} [connEvent]
	 */
	post(row, payload, ctx, connEvent) {
		const report = (/** @type {string} */ detail) => {
			connEvent?.(
				"hook_error",
				`hook "${row.name}" (${row.url}): ${detail}`,
				ctx.host,
				ctx.port,
			);
		};
		fetch(row.url, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(payload),
			signal: AbortSignal.timeout(row.timeout_ms),
		})
			.then(async (res) => {
				// drain the body so the socket can be reused/closed
				await res.text();
				if (!res.ok) report(`HTTP ${res.status}`);
			})
			.catch((err) => {
				report(err instanceof Error ? err.message : String(err));
			});
	}
}
