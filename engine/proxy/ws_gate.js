// WebSocket message gate (Phase 5). One driver per direction turns raw tunnel
// bytes into messages only when a gate is armed; untouched wire bytes always
// win (original frame bytes are forwarded verbatim unless a rule or the
// operator changed the payload). Control frames are recorded and forwarded,
// never held. A compressed message is never mutated (permessage-deflate
// context takeover would desync every later message in that direction).
import { applyWsRules, hasWsRules, RULE_MAX_BYTES } from "../pipeline/rules.js";
import { encodeDataMessage } from "./ws_codec.js";
import { GateStreamParser } from "./ws_gate_parse.js";
import {
	appendNote,
	GateRecordSink,
	WS_COMPRESSED_MUTATION,
	WS_GATE_BUFFER_OVERFLOW,
	WS_GATE_MAX_PENDING_BYTES,
	WS_RULE_SKIPPED_OVERSIZED,
} from "./ws_gate_records.js";
import { DeflateDecoder, WS_MAX_MESSAGE_BYTES } from "./ws_history.js";

export {
	WS_COMPRESSED_MUTATION,
	WS_GATE_BUFFER_OVERFLOW,
	WS_GATE_MAX_PENDING_BYTES,
	WS_RULE_SKIPPED_OVERSIZED,
} from "./ws_gate_records.js";

export class WsGate {
	/**
	 * @param {object} opts
	 * @param {boolean} [opts.deflate]
	 * @param {boolean} [opts.inScope]
	 * @param {import("../pipeline/rules.js").MrrRule[]} [opts.rules]
	 * @param {(direction: "client_to_server" | "server_to_client", bytes: Buffer) => void} opts.onWrite
	 * @param {(record: import("./ws_gate_records.js").WsGateRecord) => void} opts.onRecord
	 * @param {((message: { direction: "client_to_server" | "server_to_client", opcode: number, payload: Buffer, meta: Record<string, unknown> }) => Promise<{ action: "forward" | "drop", raw: Buffer }> | null) | null} [opts.hold]
	 * @param {() => boolean} [opts.holdActive]
	 * @param {number} [opts.maxBytes]
	 * @param {number} [opts.maxPendingBytes]
	 * @param {(n: number) => Buffer} [opts.rng]
	 * @param {() => number} [opts.now]
	 */
	constructor(opts) {
		this.deflate = opts.deflate ?? false;
		this.inScope = opts.inScope ?? false;
		this.rules = opts.rules ?? [];
		this.onWrite = opts.onWrite;
		this.hold = opts.hold ?? null;
		this.holdActive = opts.holdActive ?? null;
		this.maxBytes = opts.maxBytes ?? WS_MAX_MESSAGE_BYTES;
		this.maxPendingBytes = opts.maxPendingBytes ?? WS_GATE_MAX_PENDING_BYTES;
		this.rng = opts.rng;
		this.now = opts.now ?? Date.now;
		this.sink = new GateRecordSink({
			onRecord: opts.onRecord,
			maxBytes: this.maxBytes,
			now: this.now,
		});
		/** @type {Map<string, any>} */
		this.directions = new Map();
	}

	/**
	 * @param {"client_to_server" | "server_to_client"} direction
	 * @param {Buffer} chunk
	 */
	add(direction, chunk) {
		const state = this.#state(direction);
		state.queuedBytes += chunk.length;
		const events = state.parser.feed(chunk, state.queuedBytes);
		for (const event of events) this.#enqueue(state, direction, event);
	}

	/**
	 * @param {"client_to_server" | "server_to_client"} direction
	 * @returns {any}
	 */
	#state(direction) {
		let state = this.directions.get(direction);
		if (state === undefined) {
			state = {
				parser: new GateStreamParser(this.maxPendingBytes),
				chain: Promise.resolve(),
				inflater: null,
				queuedBytes: 0,
			};
			this.directions.set(direction, state);
		}
		return state;
	}

	/**
	 * @param {any} state
	 * @param {"client_to_server" | "server_to_client"} direction
	 * @param {any} event
	 */
	#enqueue(state, direction, event) {
		state.chain = state.chain.then(async () => {
			try {
				await this.#process(direction, state, event);
			} catch (err) {
				// a gate bug must never drop traffic: fall back to the raw bytes
				if (event.written !== true) {
					const bytes =
						event.raw ??
						event.bytes ??
						(event.raws === undefined
							? Buffer.alloc(0)
							: Buffer.concat(event.raws));
					if (bytes.length > 0) this.onWrite(direction, bytes);
				}
				if (event.kind === "message" || event.kind === "control") {
					this.sink.onRecord({
						direction,
						opcode: event.opcode ?? 0,
						payload: Buffer.alloc(0),
						size: 0,
						note: `gate-error: ${err instanceof Error ? err.message : String(err)}`,
						disposition: "forwarded",
						via: null,
						originalPayload: null,
						ts_ms: this.now(),
					});
				}
			} finally {
				state.queuedBytes = Math.max(
					0,
					state.queuedBytes - (event.consumedBytes ?? 0),
				);
			}
		});
	}

	/**
	 * @param {"client_to_server" | "server_to_client"} direction
	 * @param {any} event
	 * @param {Buffer} bytes
	 */
	#emit(direction, event, bytes) {
		event.written = true;
		this.onWrite(direction, bytes);
	}

	/**
	 * @param {"client_to_server" | "server_to_client"} direction
	 * @param {any} state
	 * @param {any} event
	 */
	async #process(direction, state, event) {
		if (event.kind === "raw") {
			this.#emit(direction, event, event.bytes);
			return;
		}
		if (event.kind === "raw-error") {
			this.#emit(direction, event, event.bytes);
			this.sink.onRecord({
				direction,
				opcode: 0,
				payload: Buffer.alloc(0),
				size: 0,
				note: event.note,
				disposition: "forwarded",
				via: null,
				originalPayload: null,
				ts_ms: this.now(),
			});
			return;
		}
		if (event.kind === "control") {
			this.#emit(direction, event, event.raw);
			this.sink.recordCapped(direction, event.opcode, event.payload, null, {
				disposition: "forwarded",
				via: null,
				originalPayload: null,
			});
			return;
		}
		const original = Buffer.concat(event.chunks, event.size);
		const originalRaw = Buffer.concat(event.raws);
		const forwarded = {
			disposition: /** @type {const} */ ("forwarded"),
			via: null,
			originalPayload: null,
		};
		const controls = Array.isArray(event.controls) ? event.controls : [];
		for (const control of controls) {
			this.sink.recordCapped(
				direction,
				control.opcode,
				control.payload,
				null,
				forwarded,
			);
		}
		const controlBytes =
			controls.length === 0
				? Buffer.alloc(0)
				: Buffer.concat(controls.map((/** @type {any} */ c) => c.raw));
		let note = null;
		let decoded = original;
		if (event.rsv1 === true) {
			if (!this.deflate) {
				note = "compressed payload (permessage-deflate was not negotiated)";
			} else {
				try {
					decoded = await this.#inflater(state).decode(original);
				} catch (err) {
					note = `deflate-error: ${err instanceof Error ? err.message : String(err)}`;
				}
			}
			// I-42: a compressed message is never mutated - re-compressing with a
			// shared window would desync every later message in this direction.
			const mutates =
				(this.hold !== null &&
					(this.holdActive === null || this.holdActive())) ||
				hasWsRules(this.rules, direction);
			if (mutates) note = appendNote(note, WS_COMPRESSED_MUTATION);
			this.#emit(direction, event, originalRaw);
			this.sink.recordCapped(direction, event.opcode, decoded, note, forwarded);
			return;
		}
		if (event.skipGate) {
			this.#emit(direction, event, originalRaw);
			this.sink.recordCapped(
				direction,
				event.opcode,
				original,
				appendNote(note, WS_GATE_BUFFER_OVERFLOW),
				forwarded,
			);
			return;
		}
		if (event.opcode !== 1 && event.opcode !== 2) {
			// reserved data opcodes are never interpreted or mutated
			this.#emit(direction, event, originalRaw);
			this.sink.recordCapped(
				direction,
				event.opcode,
				original,
				note,
				forwarded,
			);
			return;
		}
		/** @type {Buffer} */
		let current = original;
		if (this.inScope && hasWsRules(this.rules, direction)) {
			if (original.length > RULE_MAX_BYTES) {
				note = appendNote(note, WS_RULE_SKIPPED_OVERSIZED);
			} else {
				current = applyWsRules(this.rules, direction, original);
			}
		}
		const ruleChanged = !current.equals(original);
		/** @type {"forwarded" | "edited" | "dropped"} */
		let disposition = ruleChanged ? "edited" : "forwarded";
		/** @type {"intercept" | "rule" | null} */
		let via = ruleChanged ? "rule" : null;
		/** @type {Buffer} */
		let sentPayload = current;
		/** @type {Buffer | null} */
		let originalPayload = ruleChanged ? original : null;
		const holdFn = this.hold;
		const holdActive =
			holdFn !== null && (this.holdActive === null || this.holdActive());
		if (holdFn !== null && holdActive) {
			const settled = holdFn({
				direction,
				opcode: event.opcode,
				payload: current,
				meta: { direction, opcode: event.opcode, size: current.length },
			});
			if (settled !== null) {
				const outcome = await settled;
				if (outcome.action === "drop") {
					if (controlBytes.length > 0) {
						this.#emit(direction, event, controlBytes);
					} else {
						event.written = true;
					}
					this.sink.recordCapped(direction, event.opcode, sentPayload, note, {
						disposition: "dropped",
						via: "intercept",
						originalPayload: original,
					});
					return;
				}
				if (!outcome.raw.equals(current)) {
					disposition = "edited";
					via = "intercept";
					originalPayload = original;
					sentPayload = outcome.raw;
				} else if (!ruleChanged) {
					disposition = "forwarded";
					via = null;
					originalPayload = null;
					sentPayload = original;
				}
			}
		}
		if (disposition === "forwarded" && originalPayload === null) {
			this.#emit(direction, event, originalRaw);
			this.sink.recordCapped(
				direction,
				event.opcode,
				original,
				note,
				forwarded,
			);
			return;
		}
		/** @type {Buffer} */
		let outFrame;
		try {
			outFrame = encodeDataMessage({
				direction,
				opcode: event.opcode,
				payload: sentPayload,
				...(this.rng === undefined ? {} : { rng: this.rng }),
			});
		} catch (err) {
			// I-41: a message that cannot be re-encoded is forwarded untouched
			outFrame = originalRaw;
			disposition = "forwarded";
			via = null;
			sentPayload = original;
			originalPayload = null;
			note = appendNote(
				note,
				`ws-framing-unsupported: ${err instanceof Error ? err.message : String(err)}`,
			);
			this.#emit(direction, event, outFrame);
			this.sink.recordCapped(
				direction,
				event.opcode,
				sentPayload,
				note,
				forwarded,
			);
			return;
		}
		this.#emit(
			direction,
			event,
			controlBytes.length === 0
				? outFrame
				: Buffer.concat([controlBytes, outFrame]),
		);
		this.sink.recordCapped(direction, event.opcode, sentPayload, note, {
			disposition,
			via,
			originalPayload,
		});
	}

	/** @param {any} state */
	#inflater(state) {
		if (state.inflater === null) {
			state.inflater = new DeflateDecoder(this.maxBytes);
		}
		return state.inflater;
	}

	/** Resolves once every queued frame/message has been processed. */
	settled() {
		return Promise.all(
			[...this.directions.values()].map((state) => state.chain),
		);
	}

	/** Releases every inflate stream. */
	close() {
		for (const state of this.directions.values()) state.inflater?.close();
	}
}
