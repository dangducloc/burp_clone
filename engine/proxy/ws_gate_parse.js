// Per-direction frame stream parser for the WebSocket gate (Phase 5).
// Turns raw tunnel chunks into ordered gate events (raw / raw-error / control /
// message). Raw frame bytes are kept next to the decoded payload so an
// untouched message forwards byte-exact, including fragmented ones.
import { OPCODE_CLOSE, OPCODE_CONTINUATION } from "./ws_codec.js";
import { parseFrames } from "./ws_history.js";

/**
 * @typedef {Object} GateEvent
 * @property {"raw" | "raw-error" | "control" | "message"} kind
 * @property {number} consumedBytes
 * @property {Buffer} [bytes]
 * @property {string} [note]
 * @property {Buffer} [raw]
 * @property {number} [opcode]
 * @property {Buffer} [payload]
 * @property {Buffer[]} [chunks]
 * @property {Buffer[]} [raws]
 * @property {Array<{ raw: Buffer, opcode: number, payload: Buffer }>} [controls]
 * @property {number} [size]
 * @property {boolean} [rsv1]
 * @property {boolean} [skipGate]
 * @property {boolean} [written]
 */

export class GateStreamParser {
	/** @param {number} maxPendingBytes */
	constructor(maxPendingBytes) {
		this.maxPendingBytes = maxPendingBytes;
		this.buffer = Buffer.alloc(0);
		/** @type {{ opcode: number, rsv1: boolean, chunks: Buffer[], raws: Buffer[], controls: Array<{ raw: Buffer, opcode: number, payload: Buffer }>, size: number, consumedBytes: number, skipGate: boolean } | null} */
		this.fragments = null;
		this.broken = false;
	}

	/**
	 * @param {Buffer} chunk
	 * @param {number} queuedBytes - bytes already buffered/queued in this direction
	 * @returns {GateEvent[]}
	 */
	feed(chunk, queuedBytes) {
		if (this.broken) {
			return [
				{
					kind: "raw",
					bytes: Buffer.from(chunk),
					consumedBytes: chunk.length,
				},
			];
		}
		const collected =
			this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
		const { frames, rest, error } = parseFrames(collected);
		if (error !== null) {
			this.buffer = Buffer.alloc(0);
			this.broken = true;
			return [
				{
					kind: "raw-error",
					bytes: Buffer.from(collected),
					note: `frame parse stopped: ${error}`,
					consumedBytes: collected.length,
				},
			];
		}
		this.buffer = rest.length === 0 ? Buffer.alloc(0) : Buffer.from(rest);
		/** @type {GateEvent[]} */
		const events = [];
		let pos = 0;
		for (const frame of frames) {
			const end = pos + frame.totalLen;
			const raw = Buffer.from(collected.subarray(pos, end));
			pos = end;
			if (frame.opcode >= OPCODE_CLOSE) {
				if (this.fragments !== null) {
					// Interleaved control frame (RFC 6455 allows it between
					// fragments): keep it in wire order inside the message.
					this.fragments.raws.push(raw);
					this.fragments.controls.push({
						raw,
						opcode: frame.opcode,
						payload: frame.payload,
					});
					this.fragments.consumedBytes += raw.length;
				} else {
					events.push({
						kind: "control",
						raw,
						opcode: frame.opcode,
						payload: frame.payload,
						consumedBytes: raw.length,
					});
				}
				continue;
			}
			if (frame.opcode === OPCODE_CONTINUATION && this.fragments === null) {
				this.broken = true;
				this.buffer = Buffer.alloc(0);
				events.push({
					kind: "raw-error",
					bytes: raw,
					note: "frame parse stopped: continuation frame without a start frame",
					consumedBytes: raw.length,
				});
				const remaining = Buffer.from(collected.subarray(pos));
				if (remaining.length > 0) {
					events.push({
						kind: "raw",
						bytes: remaining,
						consumedBytes: remaining.length,
					});
				}
				return events;
			}
			const overLimit = queuedBytes > this.maxPendingBytes;
			if (this.fragments === null) {
				this.fragments = {
					opcode: frame.opcode,
					rsv1: frame.rsv1,
					chunks: [frame.payload],
					raws: [raw],
					controls: [],
					size: frame.payload.length,
					consumedBytes: raw.length,
					skipGate: overLimit,
				};
			} else {
				this.fragments.chunks.push(frame.payload);
				this.fragments.raws.push(raw);
				this.fragments.size += frame.payload.length;
				this.fragments.consumedBytes += raw.length;
				this.fragments.skipGate = this.fragments.skipGate || overLimit;
			}
			if (frame.fin) {
				const message = this.fragments;
				this.fragments = null;
				events.push({ kind: "message", ...message });
			}
		}
		return events;
	}
}
