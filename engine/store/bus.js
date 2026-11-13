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
 * A WebSocket message was recorded on an upgraded flow, so the UI can append
 * it to an open socket view without polling. The payload is deliberately not
 * part of the event: the UI fetches it through GET /v1/flows/:id/ws when the
 * message is selected.
 * @typedef {Object} WsMessageEvent
 * @property {number} flow_id
 * @property {"client_to_server" | "server_to_client"} direction
 * @property {number} opcode
 * @property {number} size
 */

/**
 * @param {WsMessageEvent} payload
 */
export function emitWsMessage(payload) {
	bus.emit("ws_message", payload);
}

/**
 * Active scanner progress (post-MVP backlog). `event` is "progress" while the
 * pool runs and "finished" when the scan settles; `findings` counts hits so
 * far.
 * @typedef {Object} ScannerEvent
 * @property {"progress" | "finished"} event
 * @property {number} job_id
 * @property {number} [completed]
 * @property {number} [total]
 * @property {number} [findings]
 * @property {"running" | "done" | "cancelled" | "error"} [state]
 */

/**
 * @param {ScannerEvent} payload
 */
export function emitScannerEvent(payload) {
	bus.emit("scanner", payload);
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

/**
 * Multi-step agent task progress (post-MVP backlog, ADR-20). `event` is
 * "started" when the run begins, "step" for every journal entry (a tool call
 * or its result), and "done"/"error"/"cancelled" when the task settles.
 * @typedef {Object} AgentTaskEvent
 * @property {"started" | "step" | "done" | "error" | "cancelled"} event
 * @property {number} task_id
 * @property {string} [status]
 * @property {number} [idx]
 * @property {"tool-call" | "tool-result" | "report"} [kind]
 * @property {string} [name]
 * @property {number} [bytes]
 * @property {string} [error]
 */

/**
 * @param {AgentTaskEvent} payload
 */
export function emitAgentEvent(payload) {
	bus.emit("agent", payload);
}
