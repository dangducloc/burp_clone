import { EventEmitter } from "node:events";

/**
 * In-process pub/sub between the data writers (proxy, HAR import) and the
 * API's WebSocket /events stream. Both sides already depend on the store
 * layer, so the bus lives here — no proxy → api coupling.
 *
 * Event shape (forwarded verbatim as JSON on /events):
 *   { type: "flow",       kind: "new" | "done", id, scheme?, host?, port?,
 *     method?, target?, state?, status?, length?, error? }
 *   { type: "conn_event", host, port?, kind, detail? }
 */

export const bus = new EventEmitter();
bus.setMaxListeners(64);

/**
 * @typedef {Object} FlowEvent
 * @property {"new" | "done"} kind
 * @property {number} id
 * @property {string} [scheme]
 * @property {string} [host]
 * @property {number} [port]
 * @property {string} [method]
 * @property {string} [target]
 * @property {"pending" | "complete" | "aborted" | "error"} [state]
 * @property {number | null} [status]
 * @property {number | null} [length]
 * @property {string | null} [error]
 */

/**
 * @param {FlowEvent} payload
 */
export function emitFlowEvent(payload) {
	bus.emit("flow", payload);
}

/**
 * @typedef {Object} ConnEventPayload
 * @property {string} host
 * @property {number | null} [port]
 * @property {string} kind
 * @property {string | null} [detail]
 */

/**
 * @param {ConnEventPayload} payload
 */
export function emitConnEvent(payload) {
	bus.emit("conn_event", payload);
}

/**
 * @typedef {Object} InterceptEvent
 * @property {"hold" | "forward" | "drop" | "mode"} event
 * @property {number} [id]
 * @property {"request" | "response"} [kind]
 * @property {Record<string, unknown>} [meta]
 * @property {number} [length]
 * @property {boolean} [enabled]
 */

/**
 * @param {InterceptEvent} payload
 */
export function emitInterceptEvent(payload) {
	bus.emit("intercept", payload);
}

/**
 * @typedef {Object} IntruderEvent
 * @property {"progress" | "finished" | "state"} event
 * @property {number} job_id
 * @property {number} [completed]
 * @property {number} [total]
 * @property {number} [matched]
 * @property {"running" | "paused" | "done" | "cancelled" | "error"} [state]
 */

/**
 * @param {IntruderEvent} payload
 */
export function emitIntruderEvent(payload) {
	bus.emit("intruder", payload);
}

/**
 * Hook dispatch snapshot, forwarded as `{ type: "hook", ...payload }` on
 * /events. Fields: hook_id, hook_name, event ("on_request" | "on_response"),
 * flow_id, scheme, host, port, method, target, status?, req_head_b64,
 * res_head_b64?, req_body_b64?, res_body_b64?.
 * @param {Record<string, unknown>} payload
 */
export function emitHookEvent(payload) {
	bus.emit("hook", payload);
}
