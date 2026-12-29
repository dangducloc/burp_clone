// Record shaping for the WebSocket gate (Phase 5): payload caps, notes, the
// ws_message row shape shared with the reader path, and typed refusal notes.

/** Pending bytes per direction beyond which gating is bypassed (fail-open). */
export const WS_GATE_MAX_PENDING_BYTES = 32 * 1024 * 1024;

/** Typed refusal note: the direction is compressed and cannot be mutated. */
export const WS_COMPRESSED_MUTATION = "ws-compressed-mutation-unsupported";

/** Typed refusal note: too much queued data, message forwarded raw. */
export const WS_GATE_BUFFER_OVERFLOW = "gate-buffer-overflow";

/** Note recorded when a WS rule is skipped because the payload is too large. */
export const WS_RULE_SKIPPED_OVERSIZED = "ws-rule-skipped-oversized";

/**
 * @typedef {Object} WsGateRecord
 * @property {"client_to_server" | "server_to_client"} direction
 * @property {number} opcode
 * @property {Buffer} payload
 * @property {number} size
 * @property {string | null} note
 * @property {"forwarded" | "edited" | "dropped"} disposition
 * @property {"intercept" | "rule" | null} via
 * @property {Buffer | null} originalPayload
 * @property {number} ts_ms
 */

/**
 * @param {string | null} note
 * @param {string} extra
 * @returns {string}
 */
export function appendNote(note, extra) {
	return note === null ? extra : `${note}; ${extra}`;
}

export class GateRecordSink {
	/**
	 * @param {object} opts
	 * @param {(record: WsGateRecord) => void} opts.onRecord
	 * @param {number} opts.maxBytes
	 * @param {() => number} opts.now
	 */
	constructor(opts) {
		this.onRecord = opts.onRecord;
		this.maxBytes = opts.maxBytes;
		this.now = opts.now;
	}

	/**
	 * Caps the stored payload at maxBytes; size is always the wire length.
	 * @param {Buffer} payload
	 * @returns {{ payload: Buffer, size: number, note: string | null }}
	 */
	cap(payload) {
		const size = payload.length;
		if (size <= this.maxBytes) return { payload, size, note: null };
		return {
			payload: payload.subarray(0, this.maxBytes),
			size,
			note: `truncated at ${this.maxBytes} bytes`,
		};
	}

	/**
	 * @param {"client_to_server" | "server_to_client"} direction
	 * @param {number} opcode
	 * @param {Buffer} payload
	 * @param {string | null} note
	 * @param {{ disposition: "forwarded" | "edited" | "dropped", via: "intercept" | "rule" | null, originalPayload: Buffer | null }} outcome
	 */
	recordCapped(direction, opcode, payload, note, outcome) {
		const capped = this.cap(payload);
		this.onRecord({
			direction,
			opcode,
			payload: capped.payload,
			size: capped.size,
			note: capped.note === null ? note : appendNote(note, capped.note),
			disposition: outcome.disposition,
			via: outcome.via,
			originalPayload:
				outcome.originalPayload === null
					? null
					: outcome.originalPayload.subarray(0, this.maxBytes),
			ts_ms: this.now(),
		});
	}
}
