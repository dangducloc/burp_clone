import { emitHookEvent } from "../store/bus.js";

/**
 * Hooks (M12): user-configured observers on the proxy pipeline.
 *
 * Execution model (deliberately minimal, ADR-7 aligned):
 * - `on_request` fires after Match & Replace, before the intercept gate;
 *   `on_response` fires after response M&R, before delivery.
 * - Hooks are **observe-only**. They never mutate or delay traffic —
 *   modifying traffic is what Match & Replace rules do, and mixing the two
 *   would make pipeline behaviour hard to reason about. A hook that needs to
 *   change bytes should be expressed as a rule instead.
 * - A hook POSTs a JSON snapshot to a user-configured webhook URL
 *   (fire-and-forget, bounded by timeout + maxBytes) and is mirrored on the
 *   store bus (`hook` event) so the UI/WS stream sees it too.
 * - Webhook failures are logged as conn events; they never break the proxied
 *   exchange.
 *
 * @typedef {Object} HookConfig
 * @property {number} [id]
 * @property {string} name
 * @property {"on_request" | "on_response"} event
 * @property {string} url - webhook target (http/https)
 * @property {boolean} [includeBody] - include the body (base64) in the payload
 * @property {number} [maxBytes] - per-side byte cap, default 65536
 * @property {number} [timeoutMs] - default 3000
 * @property {boolean} [enabled] - default true
 */

/**
 * @typedef {Object} HookPayloadContext
 * @property {number} flowId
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

export class HookRegistry {
	constructor() {
		/** @type {Map<number, Required<Omit<HookConfig, "id">> & { id: number }>} */
		this.hooks = new Map();
		this.nextId = 1;
	}

	/** @param {HookConfig} config */
	add(config) {
		const id = this.nextId++;
		const hook = {
			id,
			name: config.name,
			event: config.event,
			url: config.url,
			includeBody: config.includeBody ?? false,
			maxBytes: config.maxBytes ?? 65536,
			timeoutMs: config.timeoutMs ?? 3000,
			enabled: config.enabled ?? true,
		};
		this.hooks.set(id, hook);
		return hook;
	}

	/**
	 * @param {number} id
	 * @param {Partial<HookConfig>} patch
	 */
	update(id, patch) {
		const hook = this.hooks.get(id);
		if (hook === undefined) return undefined;
		const updated = { ...hook, ...patch, id };
		this.hooks.set(id, /** @type {typeof hook} */ (updated));
		return updated;
	}

	/** @param {number} id */
	remove(id) {
		return this.hooks.delete(id);
	}

	list() {
		return [...this.hooks.values()];
	}

	/**
	 * Fires every enabled hook bound to `event`. Fire-and-forget: returns
	 * immediately, webhook results land on the bus / conn events.
	 * @param {"on_request" | "on_response"} event
	 * @param {HookPayloadContext} ctx
	 * @param {(kind: string, detail: string, host: string | null, port: number | null) => void} [connEvent]
	 */
	dispatch(event, ctx, connEvent) {
		/** @type {Record<string, unknown>} */
		const base = {
			event,
			flow_id: ctx.flowId,
			scheme: ctx.scheme,
			host: ctx.host,
			port: ctx.port,
			method: ctx.method,
			target: ctx.target,
			...(ctx.status !== undefined ? { status: ctx.status } : {}),
		};
		for (const hook of this.hooks.values()) {
			if (!hook.enabled || hook.event !== event) continue;
			const payload = {
				...base,
				hook: { id: hook.id, name: hook.name },
				// heads are also capped so a 64 KiB head never defeats maxBytes
				req_head_b64: cappedB64(ctx.reqHead, hook.maxBytes),
				...(ctx.resHead !== undefined
					? { res_head_b64: cappedB64(ctx.resHead, hook.maxBytes) }
					: {}),
				...(hook.includeBody
					? {
							req_body_b64: cappedB64(
								ctx.reqBody ?? Buffer.alloc(0),
								hook.maxBytes,
							),
							res_body_b64: cappedB64(
								ctx.resBody ?? Buffer.alloc(0),
								hook.maxBytes,
							),
						}
					: {}),
			};
			emitHookEvent({ hook_id: hook.id, hook_name: hook.name, ...payload });
			// webhook POST — bounded, never awaited by the proxy pipeline
			fetch(hook.url, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(payload),
				signal: AbortSignal.timeout(hook.timeoutMs),
			}).catch((err) => {
				connEvent?.(
					"hook_error",
					`hook "${hook.name}" (${hook.url}): ${err instanceof Error ? err.message : String(err)}`,
					ctx.host,
					ctx.port,
				);
			});
		}
	}
}
