import { emitInterceptEvent } from "../store/bus.js";
import { normalizeEditedMessage } from "./intercept_edit.js";

/**
 * The intercept queue (M5): with intercept enabled, the proxy holds each
 * request (before it goes upstream) and each response (before it reaches the
 * browser) until the user acts — forward (optionally with edited bytes) or
 * drop. A timeout auto-forwards the original bytes so nothing stalls forever,
 * and disabling the queue releases everything still held.
 *
 * The queue lives in the engine process; `bc serve` passes the same instance
 * to the proxy and the API so the UI can drive it.
 */
export class InterceptQueue {
	/**
	 * @param {{ timeoutMs?: number }} [opts]
	 */
	constructor(opts = {}) {
		this.timeoutMs = opts.timeoutMs ?? 30_000;
		this.enabled = false;
		this.wsEnabled = false;
		/** @type {Map<number, { id: number, kind: "request" | "response" | "ws_message", meta: Record<string, unknown>, raw: Buffer, settled: Promise<{ action: "forward" | "drop", raw: Buffer }>, resolve: (v: { action: "forward" | "drop", raw: Buffer }) => void, timer: NodeJS.Timeout }>} */
		this.items = new Map();
		this.nextId = 1;
	}

	/**
	 * Enables or disables interception. Disabling releases every held
	 * message with its original bytes (nothing is lost).
	 * @param {boolean} on
	 */
	setEnabled(on) {
		this.enabled = on;
		if (!on) {
			for (const item of [...this.items.values()]) {
				if (item.kind !== "ws_message") this.forward(item.id);
			}
		}
		emitInterceptEvent({ event: "mode", enabled: this.enabled });
	}

	/**
	 * WebSocket interception is an independent operator toggle (Phase 5):
	 * HTTP interception must not start holding socket frames by accident.
	 * Disabling releases every held WS message with its original payload.
	 * @param {boolean} on
	 */
	setWsEnabled(on) {
		this.wsEnabled = on;
		if (!on) {
			for (const item of [...this.items.values()]) {
				if (item.kind === "ws_message") this.forward(item.id);
			}
		}
		emitInterceptEvent({
			event: "mode",
			enabled: this.enabled,
			ws_enabled: this.wsEnabled,
		});
	}

	/**
	 * @returns {Array<{ id: number, kind: "request" | "response" | "ws_message", meta: Record<string, unknown>, length: number, ts: number }>}
	 */
	list() {
		return [...this.items.values()].map((item) => ({
			id: item.id,
			kind: item.kind,
			meta: item.meta,
			length: item.raw.length,
			ts: Number(item.meta.ts ?? 0),
		}));
	}

	/**
	 * @param {number} id
	 * @returns {{ id: number, kind: "request" | "response" | "ws_message", meta: Record<string, unknown>, raw: Buffer } | undefined}
	 */
	get(id) {
		const item = this.items.get(id);
		if (item === undefined) return undefined;
		return { id: item.id, kind: item.kind, meta: item.meta, raw: item.raw };
	}

	/**
	 * Holds a message until the user acts (or the timeout auto-forwards).
	 * For `ws_message`, `raw` is the decoded message payload (text/binary);
	 * the gate re-frames an edited payload with RFC 6455 framing.
	 * @param {"request" | "response" | "ws_message"} kind
	 * @param {Record<string, unknown>} meta - host, port, method, target…
	 * @param {Buffer} raw - exact bytes about to be sent
	 * @returns {{ id: number, settled: Promise<{ action: "forward" | "drop", raw: Buffer }> }}
	 */
	hold(kind, meta, raw) {
		const id = this.nextId;
		this.nextId += 1;
		/** @type {(v: { action: "forward" | "drop", raw: Buffer }) => void} */
		let resolve = () => {};
		const settled = new Promise(
			/** @param {(v: { action: "forward" | "drop", raw: Buffer }) => void} r */
			(r) => {
				resolve = r;
			},
		);
		const item = {
			id,
			kind,
			meta: { ...meta, ts: Date.now() },
			raw,
			settled,
			resolve,
			timer: setTimeout(() => {
				this.forward(id);
			}, this.timeoutMs),
		};
		this.items.set(id, item);
		emitInterceptEvent({
			event: "hold",
			id,
			kind,
			meta: item.meta,
			length: raw.length,
		});
		return { id, settled };
	}

	/**
	 * Releases a held message, optionally with edited bytes. Edited bytes are
	 * normalized first: head CRLF framing is restored and Content-Length is
	 * reframed after a body edit (Stage 0.3) — a text-editor edit can never
	 * silently corrupt the wire.
	 * @param {number} id
	 * @param {Buffer | null} [newRaw] - edited bytes; null = forward original
	 * @returns {boolean} true when the item existed
	 */
	forward(id, newRaw = null) {
		const item = this.items.get(id);
		if (item === undefined) return false;
		this.items.delete(id);
		clearTimeout(item.timer);
		// WS payloads are not HTTP messages: no head/Content-Length fixup
		const resolved =
			newRaw === null || item.kind === "ws_message"
				? (newRaw ?? item.raw)
				: normalizeEditedMessage(newRaw, item.raw);
		item.resolve({
			action: "forward",
			raw: resolved,
		});
		emitInterceptEvent({ event: "forward", id });
		return true;
	}

	/**
	 * Drops a held message — it never reaches the other side.
	 * @param {number} id
	 * @returns {boolean} true when the item existed
	 */
	drop(id) {
		const item = this.items.get(id);
		if (item === undefined) return false;
		this.items.delete(id);
		clearTimeout(item.timer);
		item.resolve({ action: "drop", raw: item.raw });
		emitInterceptEvent({ event: "drop", id });
		return true;
	}

	/** @returns {number} held item count */
	get size() {
		return this.items.size;
	}
}
