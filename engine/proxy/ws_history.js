/**
 * WebSocket history (post-MVP backlog).
 *
 * The tunnel in `listener.js` already forwards frames byte-for-byte; this
 * module reads them so History can show what went across. It is a *reader*,
 * never a gate: a frame the reader cannot make sense of costs a message row,
 * never a dropped byte on the wire.
 *
 * `parseFrames()` is the pure part (RFC 6455): it splits an arbitrary byte
 * stream into frames and reports the unparsed tail, so a caller can feed it
 * one TCP chunk at a time. `WsHistory` adds the stateful part: it reassembles
 * fragmented messages, inflates permessage-deflate payloads, caps what is
 * stored and hands finished messages to a callback.
 *
 * Scope: exactly what History needs to display traffic — text / binary /
 * close / ping / pong, fragmentation, client masking and permessage-deflate.
 * It does not validate the protocol, and it never rewrites a byte.
 */

import { createInflateRaw } from "node:zlib";

/** Largest frame length field accepted before the stream is called broken. */
export const WS_MAX_FRAME_BYTES = 64 * 1024 * 1024;

/** Default cap on a stored message payload. */
export const WS_MAX_MESSAGE_BYTES = 1024 * 1024;

/**
 * The permessage-deflate sync-flush marker (RFC 7692). The sender flushes its
 * deflate stream at the message boundary and then *removes* these 4 bytes
 * before sending; the receiver puts them back before inflating. Without the
 * marker the inflater would keep the last bytes buffered forever.
 */
const DEFLATE_TAIL = Buffer.from([0x00, 0x00, 0xff, 0xff]);

const OPCODE_CONTINUATION = 0x0;
const OPCODE_CLOSE = 0x8;

/**
 * @typedef {Object} WsFrame
 * @property {boolean} fin
 * @property {number} opcode
 * @property {boolean} rsv1 - permessage-deflate compressed payload
 * @property {Buffer} payload - unmasked, owned by the caller
 * @property {number} totalLen - header + payload bytes this frame occupied
 */

/**
 * Splits as many complete frames as `buf` holds. An incomplete frame is left
 * in `rest` for the next chunk; an unparsable frame (reserved bits set, an
 * absurd length field) stops parsing with `error` and leaves the remaining
 * bytes in `rest`.
 * @param {Buffer} buf
 * @returns {{ frames: WsFrame[], rest: Buffer, error: string | null }}
 */
export function parseFrames(buf) {
	/** @type {WsFrame[]} */
	const frames = [];
	let offset = 0;
	while (offset + 2 <= buf.length) {
		const b0 = /** @type {number} */ (buf[offset]);
		const b1 = /** @type {number} */ (buf[offset + 1]);
		if ((b0 & 0x30) !== 0) {
			return {
				frames,
				rest: buf.subarray(offset),
				error: "reserved bits set (no compression extension negotiated)",
			};
		}
		const fin = (b0 & 0x80) !== 0;
		const rsv1 = (b0 & 0x40) !== 0;
		const opcode = b0 & 0x0f;
		const masked = (b1 & 0x80) !== 0;
		let len = b1 & 0x7f;
		let cursor = offset + 2;
		if (len === 126) {
			if (cursor + 2 > buf.length) break;
			len = buf.readUInt16BE(cursor);
			cursor += 2;
		} else if (len === 127) {
			if (cursor + 8 > buf.length) break;
			const big = buf.readBigUInt64BE(cursor);
			if (big > BigInt(WS_MAX_FRAME_BYTES)) {
				return {
					frames,
					rest: buf.subarray(offset),
					error: `frame length ${big} exceeds the ${WS_MAX_FRAME_BYTES}-byte cap`,
				};
			}
			len = Number(big);
			cursor += 8;
		}
		let mask = null;
		if (masked) {
			if (cursor + 4 > buf.length) break;
			mask = buf.subarray(cursor, cursor + 4);
			cursor += 4;
		}
		if (cursor + len > buf.length) break; // the rest of this frame is on its way
		const raw = buf.subarray(cursor, cursor + len);
		let payload;
		if (mask !== null) {
			payload = Buffer.allocUnsafe(len);
			for (let i = 0; i < len; i++) {
				payload[i] = /** @type {number} */ (raw[i]) ^ mask[i & 3];
			}
		} else {
			// copy: the tunnel's read buffer is reused by the socket
			payload = Buffer.from(raw);
		}
		frames.push({
			fin,
			opcode,
			rsv1,
			payload,
			totalLen: cursor - offset + len,
		});
		offset = cursor + len;
	}
	return { frames, rest: buf.subarray(offset), error: null };
}

/**
 * @typedef {Object} WsMessage
 * @property {"client_to_server" | "server_to_client"} direction
 * @property {number} opcode - 1 text, 2 binary, 8 close, 9 ping, 10 pong
 * @property {Buffer} payload
 * @property {number} size - payload length before truncation
 * @property {string | null} note - why the payload is not exactly what was sent
 * @property {number} ts_ms
 */

/**
 * Inflates one permessage-deflate message at a time over a *persistent*
 * inflate stream. Persistence is the point: with context takeover (the
 * default) the server's deflate window spans messages, so a fresh inflater
 * per message could only decode the first one.
 */
export class DeflateDecoder {
	/** @param {number} maxBytes */
	constructor(maxBytes) {
		// no flush options: the sync-flush marker appended per message is what
		// makes the inflater emit, and leaving the stream "open" is what makes
		// context takeover work
		this.stream = createInflateRaw();
		this.maxBytes = maxBytes;
		this.bytes = 0;
		/** @type {Buffer[]} */
		this.chunks = [];
		this.broken = null;
		this.stream.on("data", (chunk) => {
			this.bytes += chunk.length;
			if (this.bytes > this.maxBytes) {
				this.broken ??= new Error("max-output-length");
				this.stream.destroy();
				return;
			}
			this.chunks.push(/** @type {Buffer} */ (chunk));
		});
		// the decode() callback reports the error; swallow the event so an
		// unhandled 'error' cannot take the proxy down
		this.stream.on("error", () => {});
	}

	/**
	 * @param {Buffer} payload
	 * @returns {Promise<Buffer>}
	 */
	decode(payload) {
		if (this.broken !== null) return Promise.reject(this.broken);
		return new Promise((resolve, reject) => {
			this.bytes = 0;
			this.stream.write(Buffer.concat([payload, DEFLATE_TAIL]), (err) => {
				if (this.broken !== null) {
					reject(this.broken);
					return;
				}
				if (err) {
					this.broken = err;
					reject(err);
					return;
				}
				const out = Buffer.concat(this.chunks);
				this.chunks.length = 0;
				resolve(out);
			});
		});
	}

	close() {
		this.stream.close();
	}
}

/**
 * @typedef {Object} WsDirectionState
 * @property {Buffer} buffer
 * @property {{ opcode: number, rsv1: boolean, chunks: Buffer[], bytes: number } | null} fragments
 * @property {string | null} broken
 * @property {Promise<void>} chain
 * @property {DeflateDecoder | null} inflater
 */

/**
 * One instance per tunnel: it reads both directions and reports finished
 * messages through `onMessage`. Message order is preserved per direction
 * (a deflate payload is inflated asynchronously, so the callbacks are
 * chained); across directions the order is whatever the socket delivered.
 */
export class WsHistory {
	/**
	 * @param {object} opts
	 * @param {boolean} [opts.deflate] - permessage-deflate was negotiated
	 * @param {(msg: WsMessage) => void} opts.onMessage
	 * @param {number} [opts.maxBytes]
	 * @param {() => number} [opts.now]
	 */
	constructor(opts) {
		this.deflate = opts.deflate ?? false;
		this.onMessage = opts.onMessage;
		this.maxBytes = opts.maxBytes ?? WS_MAX_MESSAGE_BYTES;
		this.now = opts.now ?? Date.now;
		/** @type {Map<string, WsDirectionState>} */
		this.directions = new Map();
	}

	/**
	 * Feeds tunnel bytes for one direction.
	 * @param {"client_to_server" | "server_to_client"} direction
	 * @param {Buffer} chunk
	 */
	add(direction, chunk) {
		const state = this.#state(direction);
		if (state.broken !== null) return;
		state.buffer =
			state.buffer.length === 0 ? chunk : Buffer.concat([state.buffer, chunk]);
		const { frames, rest, error } = parseFrames(state.buffer);
		state.buffer = rest;
		if (error !== null) {
			state.broken = error;
			this.#enqueue(state, direction, {
				opcode: 0,
				payload: Buffer.alloc(0),
				size: 0,
				note: `frame parse stopped: ${error}`,
			});
			return;
		}
		for (const frame of frames) this.#frame(direction, state, frame);
	}

	/**
	 * Resolves once every message queued so far has been delivered. Inflating
	 * is asynchronous, so a caller that needs the messages now (tests, a
	 * shutdown that wants to flush) awaits this first.
	 * @returns {Promise<unknown[]>}
	 */
	settled() {
		return Promise.all(
			[...this.directions.values()].map((state) => state.chain),
		);
	}

	/** Releases the inflate streams. */
	close() {
		for (const state of this.directions.values()) state.inflater?.close();
	}

	/**
	 * @param {"client_to_server" | "server_to_client"} direction
	 * @returns {WsDirectionState}
	 */
	#state(direction) {
		let state = this.directions.get(direction);
		if (state === undefined) {
			state = {
				buffer: Buffer.alloc(0),
				fragments: null,
				broken: null,
				chain: Promise.resolve(),
				inflater: null,
			};
			this.directions.set(direction, state);
		}
		return state;
	}

	/**
	 * @param {"client_to_server" | "server_to_client"} direction
	 * @param {WsDirectionState} state
	 * @param {WsFrame} frame
	 */
	#frame(direction, state, frame) {
		if (frame.opcode >= OPCODE_CLOSE) {
			// control frames are never fragmented and never compressed; they
			// still go through the chain so a ping that follows a pending
			// deflate decode keeps its place in the history
			this.#enqueue(state, direction, {
				opcode: frame.opcode,
				payload: frame.payload,
				size: frame.payload.length,
				note: null,
			});
			return;
		}
		if (frame.opcode === OPCODE_CONTINUATION && state.fragments === null) {
			state.broken = "continuation frame without a start frame";
			this.#enqueue(state, direction, {
				opcode: 0,
				payload: Buffer.alloc(0),
				size: 0,
				note: `frame parse stopped: ${state.broken}`,
			});
			return;
		}
		if (state.fragments === null) {
			state.fragments = {
				opcode: frame.opcode,
				rsv1: frame.rsv1,
				chunks: [frame.payload],
				bytes: frame.payload.length,
			};
		} else {
			state.fragments.chunks.push(frame.payload);
			state.fragments.bytes += frame.payload.length;
		}
		if (!frame.fin) return;
		const message = state.fragments;
		state.fragments = null;
		this.#enqueue(state, direction, message);
	}

	/**
	 * Queues one message on the direction's chain, so an async deflate decode
	 * cannot reorder the messages around it.
	 * @param {WsDirectionState} state
	 * @param {"client_to_server" | "server_to_client"} direction
	 * @param {{ opcode: number, payload?: Buffer, size?: number, note?: string | null, rsv1?: boolean, chunks?: Buffer[], bytes?: number }} message
	 */
	#enqueue(state, direction, message) {
		state.chain = state.chain.then(async () => {
			const assembled = message.chunks ?? null;
			let payload =
				assembled === null
					? (message.payload ?? Buffer.alloc(0))
					: Buffer.concat(assembled, message.bytes ?? 0);
			let note = message.note ?? null;
			if (message.rsv1 === true && assembled !== null) {
				if (!this.deflate) {
					note = "compressed payload (permessage-deflate was not negotiated)";
				} else {
					const inflater = this.#inflater(state);
					try {
						payload = await inflater.decode(payload);
					} catch (err) {
						note = `deflate-error: ${/** @type {Error} */ (err).message ?? String(err)}`;
					}
				}
			}
			const size = payload.length;
			if (size > this.maxBytes) {
				payload = payload.subarray(0, this.maxBytes);
				note =
					note === null
						? `truncated at ${this.maxBytes} bytes`
						: `${note}; truncated at ${this.maxBytes} bytes`;
			}
			this.onMessage({
				direction,
				opcode: message.opcode,
				payload,
				size,
				note,
				ts_ms: this.now(),
			});
		});
	}

	/**
	 * @param {WsDirectionState} state
	 * @returns {DeflateDecoder}
	 */
	#inflater(state) {
		if (state.inflater === null) {
			state.inflater = new DeflateDecoder(this.maxBytes);
		}
		return state.inflater;
	}
}
