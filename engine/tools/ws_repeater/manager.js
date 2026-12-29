// WS Repeater manager (Stage 5.3): session lifecycle for the operator's
// hand-crafted WebSocket client.
//
// Guards (I-44), in order, before any socket exists:
//   1. scope — the target must match the current scope rules or the open is
//      refused pre-socket (the origin sees no connection);
//   2. the kill switch — a global freeze refuses the open; a network freeze
//      does NOT (`ws_repeater` is operator traffic, same as `repeater`);
//   3. the session registers in-flight so a freeze cut while it lives ends
//      the flow `aborted` with the honest cut list.
//
// One session = one flow (source `ws_repeater`, scheme `ws|wss`, status 101).
// Nothing here is reachable from MCP: the tool list has no WS send surface
// and the all-tools guard pins that.

import { classifyFailure } from "../../pipeline/failure_cause.js";
import { assertSendAllowed, registerInflight } from "../../pipeline/kill.js";
import { matchScope } from "../../pipeline/scope.js";
import {
	InvalidRequestError,
	OutOfScopeError,
} from "../../pipeline/send_errors.js";
import { emitFlowEvent, emitWsRepeaterEvent } from "../../store/bus.js";
import {
	addAuditEntry,
	createFlow,
	finishFlow,
	listScopeRules,
	recordResponseHead,
} from "../../store/repo.js";
import {
	buildUpgradeRequest,
	HANDSHAKE_TIMEOUT_MS,
	performHandshake,
	WsHandshakeError,
} from "./handshake.js";
import { WsRepeaterSession } from "./session.js";

/**
 * @typedef {Object} WsRepeaterOpenInput
 * @property {"ws" | "wss"} wsScheme
 * @property {string} host
 * @property {number} port
 * @property {string} path
 * @property {Buffer | null} [reqHead] - a recorded request head whose
 *   application headers the handshake preserves
 * @property {Array<{ name: string, value: string }> | null} [headers]
 * @property {number} [handshakeTimeoutMs]
 */
export class WsRepeaterManager {
	/**
	 * @param {object} opts
	 * @param {import("better-sqlite3").Database} opts.db
	 * @param {import("../../store/blobs.js").BlobStore | null} [opts.blobStore]
	 * @param {import("../../store/batch_writer.js").BatchWriter | null} [opts.writer]
	 * @param {number} [opts.idleTimeoutMs]
	 */
	constructor(opts) {
		this.db = opts.db;
		this.blobStore = opts.blobStore ?? null;
		this.writer = opts.writer ?? null;
		this.idleTimeoutMs = opts.idleTimeoutMs ?? 60_000;
		/** @type {Map<number, WsRepeaterSession>} */
		this.sessions = new Map();
		this.nextSessionId = 1;
	}

	/** @param {number} id @returns {WsRepeaterSession | undefined} */
	get(id) {
		return this.sessions.get(id);
	}

	/** @returns {Array<ReturnType<WsRepeaterSession["summary"]>>} */
	list() {
		return [...this.sessions.values()]
			.sort((a, b) => a.id - b.id)
			.map((session) => session.summary());
	}

	/**
	 * Opens a session: guards → flow → handshake → live socket.
	 * @param {WsRepeaterOpenInput} input
	 * @returns {Promise<ReturnType<WsRepeaterSession["summary"]>>}
	 */
	async open(input) {
		const startedAt = Date.now();
		const host = input.host;
		const port = input.port;
		const path = input.path;
		// Guard 1: scope, pre-socket — audited like every other blocked send
		if (!matchScope(listScopeRules(this.db), host, path)) {
			addAuditEntry(this.db, {
				actor: "system",
				action: "send-blocked-out-of-scope",
				params: JSON.stringify({
					source: "ws_repeater",
					host,
					port,
					path,
				}),
				resultSummary: `blocked ws_repeater open to ${host}:${port}`,
			});
			throw new OutOfScopeError({ host, port, path });
		}
		// Guard 2: the operator kill switch (global freeze refuses here)
		assertSendAllowed(this.db, "ws_repeater");

		const { bytes, key } = buildUpgradeRequest({
			scheme: input.wsScheme,
			host,
			port,
			path,
			reqHead: input.reqHead ?? null,
			headers: input.headers ?? null,
		});
		const flowId = createFlow(this.db, {
			source: "ws_repeater",
			scheme: input.wsScheme,
			host,
			port,
			method: "GET",
			target: path,
			httpVersion: "HTTP/1.1",
			reqHead: bytes,
			inScope: true,
		});
		emitFlowEvent({
			kind: "new",
			id: flowId,
			scheme: input.wsScheme,
			host,
			port,
			method: "GET",
			target: path,
		});

		// Guard 3: in-flight for the whole session life — a freeze cut aborts
		// the handshake or the live socket, and the flow ends `aborted`
		const abortController = new AbortController();
		/** @type {{ socket: import("node:net").Socket | null }} */
		const holder = { socket: null };
		/** @type {WsRepeaterSession | null} */
		let session = null;
		let openSettled = false;
		const inflight = registerInflight({
			label: () => `WS ${input.wsScheme}://${host}:${port}${path}`,
			flowId: () => flowId,
			abort: () => {
				abortController.abort();
				holder.socket?.destroy();
				session?.abort("frozen");
			},
			// terminal once the open failed OR once the live session ends —
			// while the session lives it must stay cuttable
			done: () => (session !== null ? session.finished : openSettled),
		});
		try {
			const result = await performHandshake({
				scheme: input.wsScheme,
				host,
				port,
				bytes,
				key,
				timeoutMs: input.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS,
				signal: abortController.signal,
				onSocket: (socket) => {
					holder.socket = socket;
				},
			});
			session = new WsRepeaterSession({
				id: this.nextSessionId++,
				flowId,
				db: this.db,
				writer: this.writer,
				target: {
					scheme: input.wsScheme,
					host,
					port,
					path,
				},
				socket: result.socket,
				trailing: result.trailing,
				idleTimeoutMs: this.idleTimeoutMs,
				inflight,
				onEvent: (payload) => emitWsRepeaterEvent(payload),
				onFinished: (finished) => this.sessions.delete(finished.id),
			});
			recordResponseHead(this.db, flowId, {
				status: 101,
				resHead: result.resHead,
			});
			this.sessions.set(session.id, session);
			openSettled = true;
			emitWsRepeaterEvent({
				event: "open",
				id: session.id,
				flow_id: flowId,
			});
			return session.summary();
		} catch (err) {
			openSettled = true;
			const handshake =
				err instanceof WsHandshakeError
					? err
					: new WsHandshakeError(
							err instanceof Error ? err.message : String(err),
							null,
						);
			if (handshake.resHead !== null) {
				recordResponseHead(this.db, flowId, {
					status: handshake.status,
					resHead: handshake.resHead,
				});
			}
			finishFlow(this.db, flowId, {
				state: handshake.aborted ? "aborted" : "error",
				error: handshake.aborted ? null : handshake.message,
				// a refused upgrade is an application reply (recorded via status),
				// not a transport failure — only transport errors get a cause
				cause:
					handshake.aborted || handshake.status !== null
						? null
						: classifyFailure(handshake),
				durationMs: Date.now() - startedAt,
			});
			emitFlowEvent({ kind: "done", id: flowId, host, status: null });
			throw handshake;
		}
	}

	/**
	 * Sends one frame on a live session. Returns null when the id is unknown.
	 * @param {number} id
	 * @param {{ opcode: number, payload: Buffer }} frame
	 * @returns {ReturnType<WsRepeaterSession["summary"]> | null}
	 */
	send(id, frame) {
		const session = this.sessions.get(id);
		if (session === undefined) return null;
		try {
			session.send(frame.opcode, frame.payload);
		} catch (err) {
			throw new InvalidRequestError(
				`cannot send on session ${id}: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
		return session.summary();
	}

	/**
	 * Starts the close handshake on a session. Returns null when unknown.
	 * @param {number} id
	 * @param {number} [code]
	 * @returns {ReturnType<WsRepeaterSession["summary"]> | null}
	 */
	close(id, code = 1000) {
		const session = this.sessions.get(id);
		if (session === undefined) return null;
		const payload = Buffer.alloc(2);
		payload.writeUInt16BE(code);
		try {
			session.send(8, payload);
		} catch (err) {
			throw new InvalidRequestError(
				`cannot close session ${id}: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
		return session.summary();
	}

	/**
	 * Engine shutdown: cuts every live session (flows end `aborted`) and lets
	 * the readers finish recording what already arrived.
	 * @returns {Promise<void>}
	 */
	async closeAll() {
		const live = [...this.sessions.values()];
		for (const session of live) session.abort("shutdown");
		await Promise.allSettled(live.map((session) => session.settled()));
	}
}
