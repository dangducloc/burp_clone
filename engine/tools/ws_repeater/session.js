// WS Repeater session (Stage 5.3): one live client socket bound to one flow.
//
// The operator's frames are written masked with a fresh mask per frame (the
// ws_codec encoder guarantees that); server frames are read through the same
// WsHistory reader the proxy tunnel uses (64 MiB frame cap, 1 MiB stored
// payload truncation with an honest note). Every message lands in
// `ws_message` in wire order — sent = client_to_server, received =
// server_to_client, disposition forwarded — so the flow reads exactly like a
// proxied upgrade in History.
//
// Lifecycle: the flow finishes `complete` when the socket closes (idle
// timeout included) and `aborted` on a kill-switch cut or engine shutdown.

import { unregisterInflight } from "../../pipeline/kill.js";
import {
	encodeFrame,
	OPCODE_BINARY,
	OPCODE_CLOSE,
	OPCODE_PING,
	OPCODE_PONG,
	OPCODE_TEXT,
} from "../../proxy/ws_codec.js";
import { WS_MAX_MESSAGE_BYTES, WsHistory } from "../../proxy/ws_history.js";
import { emitFlowEvent, emitWsMessage } from "../../store/bus.js";
import { addWsMessage, finishFlow } from "../../store/repo.js";

/** Grace period for the close handshake before the socket is force-closed. */
const CLOSE_GRACE_MS = 1000;

/**
 * Opcodes the operator may send: data (text/binary) and control (close,
 * ping, pong). Reserved opcodes (0, 3-7, 11-15) are refused — the codec
 * would encode them, but no RFC 6455 endpoint accepts them.
 */
const SENDABLE_OPCODES = new Set([
	OPCODE_TEXT,
	OPCODE_BINARY,
	OPCODE_CLOSE,
	OPCODE_PING,
	OPCODE_PONG,
]);

/**
 * @typedef {Object} SessionTarget
 * @property {"ws" | "wss"} scheme
 * @property {string} host
 * @property {number} port
 * @property {string} path
 */

/**
 * @typedef {Object} WsRepeaterSessionOptions
 * @property {number} id
 * @property {number} flowId
 * @property {import("better-sqlite3").Database} db
 * @property {import("../../store/batch_writer.js").BatchWriter | null} [writer]
 * @property {SessionTarget} target
 * @property {import("node:net").Socket} socket
 * @property {Buffer} [trailing] - server bytes that arrived with the 101
 * @property {number} [idleTimeoutMs]
 * @property {import("../../pipeline/kill.js").InflightEntry} [inflight]
 * @property {(payload: import("../../store/bus.js").WsRepeaterEvent) => void} [onEvent]
 * @property {(session: WsRepeaterSession) => void} [onFinished]
 */
export class WsRepeaterSession {
	/**
	 * @param {WsRepeaterSessionOptions} opts
	 */
	constructor(opts) {
		this.id = opts.id;
		this.flowId = opts.flowId;
		this.db = opts.db;
		this.writer = opts.writer ?? null;
		this.target = opts.target;
		this.socket = opts.socket;
		this.state = /** @type {"open" | "closing"} */ ("open");
		this.frames = 0;
		this.openedAtMs = Date.now();
		this.idleTimeoutMs = opts.idleTimeoutMs ?? 60_000;
		this.inflight = opts.inflight ?? null;
		this.onEvent = opts.onEvent ?? (() => {});
		this.onFinished = opts.onFinished ?? (() => {});
		/** sent or received a close frame — the handshake is under way */
		this.closeSeen = false;
		this.finished = false;
		/** @type {NodeJS.Timeout | null} */
		this.idleTimer = null;
		/** @type {NodeJS.Timeout | null} */
		this.graceTimer = null;
		this.reader = new WsHistory({
			deflate: false,
			maxBytes: WS_MAX_MESSAGE_BYTES,
			onMessage: (message) => this.#onServerMessage(message),
		});
		this.socket.on("data", (chunk) =>
			this.#onData(/** @type {Buffer} */ (chunk)),
		);
		this.socket.once("close", () => this.#onSocketClosed());
		this.socket.once("error", () => {
			// the close event follows and terminates the session; just stop the
			// reader so a broken stream cannot queue more work
			this.reader.close();
		});
		if (opts.trailing !== undefined && opts.trailing.length > 0) {
			this.#onData(opts.trailing);
		}
		this.#touchIdle();
	}

	/** @returns {{ id: number, flow_id: number, scheme: string, host: string, port: number, path: string, state: string, frames: number, opened_at_ms: number }} */
	summary() {
		return {
			id: this.id,
			flow_id: this.flowId,
			scheme: this.target.scheme,
			host: this.target.host,
			port: this.target.port,
			path: this.target.path,
			state: this.state,
			frames: this.frames,
			opened_at_ms: this.openedAtMs,
		};
	}

	/** Resolves once every queued server message has been delivered. */
	settled() {
		return this.reader.settled();
	}

	/**
	 * Sends one frame to the origin. Client frames are always masked, with a
	 * fresh mask per frame (encodeFrame's contract).
	 * @param {number} opcode
	 * @param {Buffer} [payload]
	 */
	send(opcode, payload = Buffer.alloc(0)) {
		if (this.finished || this.state !== "open") {
			throw new Error("session is not open");
		}
		if (!SENDABLE_OPCODES.has(opcode)) {
			throw new Error(`unsupported websocket opcode: ${opcode}`);
		}
		const frame = encodeFrame({ opcode, payload, masked: true });
		if (opcode === OPCODE_CLOSE) {
			this.closeSeen = true;
			this.state = "closing";
			this.#scheduleForceClose();
		}
		this.socket.write(frame);
		this.#touchIdle();
		this.#record({
			direction: "client_to_server",
			opcode,
			payload,
			size: payload.length,
			note: null,
			ts_ms: Date.now(),
		});
	}

	/**
	 * Kill-switch cut / engine shutdown: the flow ends `aborted`.
	 * @param {string} [reason]
	 */
	abort(reason = "aborted") {
		this.#terminate("aborted", null, reason);
	}

	// --- internals ---------------------------------------------------------

	/** @param {Buffer} chunk */
	#onData(chunk) {
		this.#touchIdle();
		this.reader.add("server_to_client", chunk);
	}

	/**
	 * @param {import("../../proxy/ws_history.js").WsMessage} message
	 */
	#onServerMessage(message) {
		if (this.finished) return;
		this.#record({
			direction: "server_to_client",
			opcode: message.opcode,
			payload: message.payload,
			size: message.size,
			note: message.note,
			ts_ms: message.ts_ms,
		});
		// opcode 0 is the reader's "stream is broken" marker — the framing
		// desynced, so the socket cannot be trusted any further
		if (message.opcode === 0) {
			this.#terminate("complete", null, "frame parse failed");
			return;
		}
		if (message.opcode === OPCODE_CLOSE) {
			this.#answerClose();
			return;
		}
		if (message.opcode === OPCODE_PING && this.state === "open") {
			// a real client answers pings so the origin keeps the session; both
			// the ping and the automatic pong are recorded
			this.socket.write(
				encodeFrame({
					opcode: OPCODE_PONG,
					payload: message.payload,
					masked: true,
				}),
			);
			this.#record({
				direction: "client_to_server",
				opcode: OPCODE_PONG,
				payload: message.payload,
				size: message.payload.length,
				note: "automatic pong",
				ts_ms: Date.now(),
			});
		}
	}

	/** The origin closed: echo the close frame and wind the session down. */
	#answerClose() {
		if (this.closeSeen) {
			this.#scheduleForceClose();
			return;
		}
		this.closeSeen = true;
		this.state = "closing";
		this.socket.write(encodeFrame({ opcode: OPCODE_CLOSE, masked: true }));
		this.#record({
			direction: "client_to_server",
			opcode: OPCODE_CLOSE,
			payload: Buffer.alloc(0),
			size: 0,
			note: "close echo",
			ts_ms: Date.now(),
		});
		this.#scheduleForceClose();
	}

	#onSocketClosed() {
		this.#terminate("complete", null, null);
	}

	/** Destroys the socket if the close handshake never completes. */
	#scheduleForceClose() {
		if (this.graceTimer !== null) return;
		this.graceTimer = setTimeout(() => {
			this.graceTimer = null;
			this.socket.destroy();
		}, CLOSE_GRACE_MS);
		this.graceTimer.unref();
	}

	#touchIdle() {
		if (this.idleTimer !== null) clearTimeout(this.idleTimer);
		this.idleTimer = setTimeout(() => {
			this.idleTimer = null;
			this.#terminate("complete", null, "idle-timeout");
		}, this.idleTimeoutMs);
		this.idleTimer.unref();
	}

	#clearTimers() {
		if (this.idleTimer !== null) {
			clearTimeout(this.idleTimer);
			this.idleTimer = null;
		}
		if (this.graceTimer !== null) {
			clearTimeout(this.graceTimer);
			this.graceTimer = null;
		}
	}

	/**
	 * Persists one message row (through the batch writer when there is one)
	 * and pushes the metadata-only events the UI refreshes on.
	 * @param {{ direction: "client_to_server" | "server_to_client", opcode: number, payload: Buffer, size: number, note: string | null, ts_ms: number }} message
	 */
	#record(message) {
		this.frames++;
		const row = {
			flowId: this.flowId,
			direction: message.direction,
			opcode: message.opcode,
			payload: message.payload,
			size: message.size,
			note: message.note,
			tsMs: message.ts_ms,
		};
		const emitMeta = () => {
			emitWsMessage({
				flow_id: this.flowId,
				direction: message.direction,
				opcode: message.opcode,
				size: message.size,
				disposition: "forwarded",
				via: null,
			});
			this.#emit({
				event: "frame",
				direction: message.direction,
				opcode: message.opcode,
				size: message.size,
			});
		};
		if (this.writer === null) {
			if (addWsMessage(this.db, row) > 0) emitMeta();
			return;
		}
		this.writer.enqueue(() => {
			if (addWsMessage(this.db, row) > 0) emitMeta();
		});
	}

	/**
	 * @param {Omit<import("../../store/bus.js").WsRepeaterEvent, "id" | "flow_id">} payload
	 */
	#emit(payload) {
		this.onEvent({ ...payload, id: this.id, flow_id: this.flowId });
	}

	/**
	 * Terminal transition. `state` "complete" = the close handshake or idle
	 * timeout ended the session; "aborted" = a cut or shutdown. `detail`
	 * explains non-obvious ends (idle-timeout, frame parse failed) without
	 * becoming a flow error — the exchange itself did not fail.
	 * @param {"complete" | "aborted"} state
	 * @param {string | null} error
	 * @param {string | null} detail
	 */
	#terminate(state, error, detail) {
		if (this.finished) return;
		this.finished = true;
		this.state = "closing";
		this.#clearTimers();
		this.socket.destroy();
		// a db that closed under a live session is an embedder ordering bug
		// (serve.js closes sessions first) — the session still must not crash
		// the process from a socket event
		let finished = false;
		try {
			finished = finishFlow(this.db, this.flowId, {
				state,
				error,
				durationMs: Date.now() - this.openedAtMs,
			});
		} catch {
			finished = false;
		}
		if (finished) {
			emitFlowEvent({
				kind: "done",
				id: this.flowId,
				host: this.target.host,
				status: 101,
			});
		}
		unregisterInflight(this.inflight);
		this.onFinished(this);
		this.#emit({
			event: "closed",
			state,
			...(detail === null ? {} : { detail }),
		});
		this.reader.close();
	}
}
