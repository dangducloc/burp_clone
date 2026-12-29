import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
	encodeDataMessage,
	encodeFrame,
	OPCODE_BINARY,
	OPCODE_TEXT,
	opcodeName,
} from "../engine/proxy/ws_codec.js";
import { parseFrames } from "../engine/proxy/ws_history.js";
import { stripWebSocketExtensions } from "../engine/proxy/ws_passthrough.js";

const FIXED_MASK = () => Buffer.from([0x12, 0x34, 0x56, 0x78]);

describe("websocket frame encoder", () => {
	it("uses minimal length encoding at every RFC 6455 boundary", () => {
		for (const len of [0, 1, 125, 126, 65535, 65536]) {
			const payload = Buffer.alloc(len, 0x41);
			const frame = encodeFrame({
				opcode: OPCODE_BINARY,
				payload,
				masked: false,
			});
			const expectedHeader = len < 126 ? 2 : len < 65536 ? 4 : 10;
			expect(frame.length).toBe(expectedHeader + len);
			expect(frame[1] & 0x80).toBe(0);
			if (len < 126) expect(frame[1]).toBe(len);
			if (len >= 126 && len < 65536) {
				expect(frame[1]).toBe(126);
				expect(frame.readUInt16BE(2)).toBe(len);
			}
			if (len >= 65536) {
				expect(frame[1]).toBe(127);
				expect(Number(frame.readBigUInt64BE(2))).toBe(len);
			}
			const parsed = parseFrames(frame);
			expect(parsed.error).toBeNull();
			expect(parsed.frames).toHaveLength(1);
			expect(parsed.frames[0]?.payload.equals(payload)).toBe(true);
			expect(parsed.frames[0]?.opcode).toBe(OPCODE_BINARY);
		}
	});

	it("masks client frames with a fresh random mask and never server frames", () => {
		const first = encodeFrame({
			opcode: OPCODE_TEXT,
			payload: Buffer.from("hello"),
			masked: true,
		});
		const second = encodeFrame({
			opcode: OPCODE_TEXT,
			payload: Buffer.from("hello"),
			masked: true,
		});
		expect(first[1] & 0x80).toBe(0x80);
		expect(second[1] & 0x80).toBe(0x80);
		expect(first.subarray(2, 6).equals(second.subarray(2, 6))).toBe(false);
		expect(parseFrames(first).frames[0]?.payload.toString()).toBe("hello");
		expect(parseFrames(second).frames[0]?.payload.toString()).toBe("hello");

		const server = encodeDataMessage({
			direction: "server_to_client",
			opcode: OPCODE_TEXT,
			payload: Buffer.from("hello"),
		});
		expect(server[1] & 0x80).toBe(0);
		expect(server.subarray(2).toString()).toBe("hello");
	});

	it("uses the injectable RNG and validates it", () => {
		const frame = encodeFrame({
			opcode: OPCODE_TEXT,
			payload: Buffer.from("abc"),
			masked: true,
			rng: FIXED_MASK,
		});
		expect(frame.subarray(2, 6)).toEqual(FIXED_MASK());
		expect(parseFrames(frame).frames[0]?.payload.toString()).toBe("abc");
		expect(() =>
			encodeFrame({
				opcode: 1,
				payload: Buffer.alloc(1),
				masked: true,
				rng: () => Buffer.alloc(3),
			}),
		).toThrow(/mask/);
		expect(() => encodeFrame({ opcode: 0x10 })).toThrow(/opcode/);
		expect(opcodeName(1)).toBe("text");
		expect(opcodeName(99)).toBe("99");
	});

	it("strips Sec-WebSocket-Extensions without corrupting head framing or body", () => {
		const body = Buffer.from([0xde, 0xad, 0xbe, 0xef]);
		const req = Buffer.concat([
			Buffer.from(
				"GET /ws HTTP/1.1\r\nHost: x\r\nSec-WebSocket-Extensions: permessage-deflate\r\nUpgrade: websocket\r\n\r\n",
				"latin1",
			),
			body,
		]);
		const stripped = stripWebSocketExtensions(req);
		expect(stripped.stripped).toBe(true);
		expect(
			stripped.bytes
				.subarray(0, stripped.bytes.length - body.length)
				.toString("latin1"),
		).toBe("GET /ws HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\n\r\n");
		expect(stripped.bytes.subarray(-body.length).equals(body)).toBe(true);
		const untouched = Buffer.from(
			"GET /ws HTTP/1.1\r\nHost: x\r\n\r\n",
			"latin1",
		);
		const same = stripWebSocketExtensions(untouched);
		expect(same.stripped).toBe(false);
		expect(same.bytes).toBe(untouched);
	});

	it("fast-check: encode -> parseFrames round-trips arbitrary frames", () => {
		fc.assert(
			fc.property(
				fc.constantFrom(1, 2),
				fc.boolean(),
				fc.boolean(),
				fc.boolean(),
				fc.uint8Array({ maxLength: 300 }),
				(opcode, fin, rsv1, masked, bytes) => {
					const payload = Buffer.from(bytes);
					const encoded = encodeFrame({
						opcode,
						fin,
						rsv1,
						masked,
						payload,
						rng: FIXED_MASK,
					});
					const parsed = parseFrames(encoded);
					if (parsed.error !== null) return false;
					const f = parsed.frames[0];
					return (
						parsed.frames.length === 1 &&
						f !== undefined &&
						f.opcode === opcode &&
						f.fin === fin &&
						f.rsv1 === rsv1 &&
						f.payload.equals(payload) &&
						f.totalLen === encoded.length &&
						parsed.rest.length === 0 &&
						(encoded[1] & 0x80) === (masked ? 0x80 : 0)
					);
				},
			),
		);
	});
});
