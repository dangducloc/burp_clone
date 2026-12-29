// WebSocket frame codec (Phase 5). The reader (`ws_history.js`) only parses;
// mutation needs a writer that can never emit invalid framing: minimal length
// encoding, a fresh random mask on every client frame, server frames unmasked.
import { randomBytes } from "node:crypto";

export const OPCODE_CONTINUATION = 0x0;
export const OPCODE_TEXT = 0x1;
export const OPCODE_BINARY = 0x2;
export const OPCODE_CLOSE = 0x8;
export const OPCODE_PING = 0x9;
export const OPCODE_PONG = 0xa;

/** RFC 6455 opcode names, for display/gate meta. */
export const WS_OPCODE_NAMES = {
	0: "continuation",
	1: "text",
	2: "binary",
	8: "close",
	9: "ping",
	10: "pong",
};

/**
 * @param {number} opcode
 * @returns {string}
 */
export function opcodeName(opcode) {
	return (
		WS_OPCODE_NAMES[/** @type {keyof typeof WS_OPCODE_NAMES} */ (opcode)] ??
		String(opcode)
	);
}

/**
 * Encodes one complete RFC 6455 frame. `masked` generates a FRESH random mask
 * through `rng` (injectable for tests); callers never reuse a mask across
 * frames, which RFC 6455 requires for client frames.
 *
 * @param {object} opts
 * @param {number} opts.opcode
 * @param {Buffer} [opts.payload]
 * @param {boolean} [opts.fin]
 * @param {boolean} [opts.rsv1]
 * @param {boolean} [opts.masked]
 * @param {(n: number) => Buffer} [opts.rng]
 * @returns {Buffer}
 */
export function encodeFrame(opts) {
	const payload = opts.payload ?? Buffer.alloc(0);
	const fin = opts.fin ?? true;
	const rsv1 = opts.rsv1 ?? false;
	const masked = opts.masked ?? false;
	const opcode = opts.opcode;
	if (!Number.isInteger(opcode) || opcode < 0 || opcode > 0x0f) {
		throw new RangeError(`invalid websocket opcode: ${opcode}`);
	}
	if (masked && payload.length > 0x7fffffff) {
		throw new RangeError("masked frame payload too large");
	}
	/** @type {number[]} */
	const header = [(fin ? 0x80 : 0x00) | (rsv1 ? 0x40 : 0x00) | opcode, 0];
	if (payload.length < 126) {
		header[1] = payload.length;
	} else if (payload.length < 65536) {
		header[1] = 126;
		header.push((payload.length >> 8) & 0xff, payload.length & 0xff);
	} else {
		header[1] = 127;
		const big = Buffer.alloc(8);
		big.writeBigUInt64BE(BigInt(payload.length));
		header.push(...big);
	}
	if (!masked) {
		return Buffer.concat([Buffer.from(header), payload]);
	}
	header[1] |= 0x80;
	const mask = (opts.rng ?? randomBytes)(4);
	if (!Buffer.isBuffer(mask) || mask.length !== 4) {
		throw new RangeError("mask generator must return 4 bytes");
	}
	const maskedPayload = Buffer.allocUnsafe(payload.length);
	for (let i = 0; i < payload.length; i++) {
		maskedPayload[i] = /** @type {number} */ (payload[i]) ^ mask[i & 3];
	}
	return Buffer.concat([Buffer.from(header), mask, maskedPayload]);
}

/**
 * Encodes an edited message as one final data frame. Client → server frames
 * are masked with a fresh mask; server → client frames are never masked.
 * @param {object} opts
 * @param {"client_to_server" | "server_to_client"} opts.direction
 * @param {number} opts.opcode - data opcode (1 text, 2 binary)
 * @param {Buffer} opts.payload
 * @param {(n: number) => Buffer} [opts.rng]
 * @returns {Buffer}
 */
export function encodeDataMessage(opts) {
	return encodeFrame({
		opcode: opts.opcode,
		payload: opts.payload,
		fin: true,
		masked: opts.direction === "client_to_server",
		...(opts.rng === undefined ? {} : { rng: opts.rng }),
	});
}
