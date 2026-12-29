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
 * @property {string} [cause] - typed failure cause (Stage 0.4)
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
 * @property {"request" | "response" | "ws_message"} [kind]
 * @property {Record<string, unknown>} [meta]
 * @property {number} [length]
 * @property {boolean} [enabled]
 * @property {boolean} [ws_enabled]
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
 * A WebSocket message was recorded on an upgraded flow, so the UI can append
 * it to an open socket view without polling. The payload is deliberately not
 * part of the event: the UI fetches it through GET /v1/flows/:id/ws when the
 * message is selected.
 * @typedef {Object} WsMessageEvent
 * @property {number} flow_id
 * @property {"client_to_server" | "server_to_client"} direction
 * @property {number} opcode
 * @property {number} size
 * @property {"forwarded" | "edited" | "dropped"} [disposition]
 * @property {"intercept" | "rule" | null} [via]
 */

/**
 * @param {WsMessageEvent} payload
 */
export function emitWsMessage(payload) {
	bus.emit("ws_message", payload);
}

/**
 * A WS Repeater session changed (Stage 5.3): opened, a frame arrived, or it
 * ended. Metadata only, like `ws_message` — payloads are read through
 * GET /v1/flows/:id/ws, never streamed through the event connection.
 * @typedef {Object} WsRepeaterEvent
 * @property {"open" | "frame" | "closed"} event
 * @property {number} id - session id
 * @property {number} flow_id
 * @property {"client_to_server" | "server_to_client"} [direction]
 * @property {number} [opcode]
 * @property {number} [size]
 * @property {"complete" | "aborted"} [state] - on "closed"
 * @property {string} [detail] - idle-timeout, frame parse failed, frozen…
 */

/**
 * @param {WsRepeaterEvent} payload
 */
export function emitWsRepeaterEvent(payload) {
	bus.emit("ws_repeater", payload);
}

/**
 * Something the browser extension did (post-MVP backlog): a batch of DOM sink
 * hits was stored, or the user asked for a page in Repeater. Forwarded as
 * `{ type: "browser", ...payload }` on /events.
 * @typedef {Object} BrowserMessageEvent
 * @property {"dom_sinks" | "send_to_repeater"} kind
 * @property {number} [count]
 * @property {number | null} [flow_id]
 * @property {string} [url]
 */

/**
 * @param {BrowserMessageEvent} payload
 */
export function emitBrowserMessage(payload) {
	bus.emit("browser", payload);
}

/**
 * An out-of-band callback landed on the OAST listener (post-MVP backlog).
 * `known` is false when the token does not match a generated payload — the
 * callback is still recorded.
 * @typedef {Object} OastEvent
 * @property {string} token
 * @property {boolean} known
 * @property {number} interaction_id
 * @property {string} method
 * @property {string} path
 * @property {string} remote_addr
 */

/**
 * @param {OastEvent} payload
 */
export function emitOastEvent(payload) {
	bus.emit("oast", payload);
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
