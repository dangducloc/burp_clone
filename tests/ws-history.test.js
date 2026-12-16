import {
	createDeflateRaw,
	deflateRawSync,
	constants as zlibConstants,
} from "node:zlib";
import { describe, expect, it } from "vitest";
import { parseFrames, WsHistory } from "../engine/proxy/ws_history.js";

/** The permessage-deflate sync-flush marker a compressible message needs. */
const DEFLATE_TAIL = Buffer.from([0x00, 0x00, 0xff, 0xff]);

/**
 * Builds one frame. Client frames are masked (RFC 6455 requires it) — pass
 * `mask` to exercise the unmasking path.
 * @param {object} opts
 * @param {number} [opts.opcode]
 * @param {string | Buffer} [opts.payload]
 * @param {boolean} [opts.fin]
 * @param {boolean} [opts.rsv1]
 * @param {Buffer | null} [opts.mask]
 * @returns {Buffer}
 */
function frame(opts = {}) {
	const body = Buffer.isBuffer(opts.payload)
		? opts.payload
		: Buffer.from(opts.payload ?? "", "utf8");
	const opcode = opts.opcode ?? 1;
	const fin = opts.fin ?? true;
	const rsv1 = opts.rsv1 ?? false;
	const mask = opts.mask ?? null;
	/** @type {number[]} */
	const header = [(fin ? 0x80 : 0x00) | (rsv1 ? 0x40 : 0x00) | opcode, 0];
	if (body.length < 126) {
		header[1] = body.length;
	} else if (body.length < 65536) {
		header[1] = 126;
		header.push((body.length >> 8) & 0xff, body.length & 0xff);
	} else {
		header[1] = 127;
		const big = Buffer.alloc(8);
		big.writeBigUInt64BE(BigInt(body.length));
		header.push(...big);
	}
	if (mask !== null) header[1] |= 0x80;
	/** @type {Buffer[]} */
	const parts = [Buffer.from(header)];
	if (mask !== null) {
		parts.push(mask);
		const masked = Buffer.allocUnsafe(body.length);
		for (let i = 0; i < body.length; i++) {
			masked[i] = body[i] ^ mask[i & 3];
		}
		parts.push(masked);
	} else {
		parts.push(body);
	}
	return Buffer.concat(parts);
}

const MASK = Buffer.from([0x37, 0xfa, 0x21, 0x3d]);

describe("websocket frame parsing", () => {
	it("splits an unmasked text frame", () => {
		const buf = frame({ payload: "hello" });
		const { frames, rest, error } = parseFrames(buf);
		expect(error).toBeNull();
		expect(rest.length).toBe(0);
		expect(frames).toHaveLength(1);
		expect(frames[0]?.opcode).toBe(1);
		expect(frames[0]?.fin).toBe(true);
		expect(frames[0]?.payload.toString("utf8")).toBe("hello");
	});

	it("unmasks a masked client frame", () => {
		const { frames } = parseFrames(
			frame({ payload: "user=admin", mask: MASK }),
		);
		expect(frames[0]?.payload.toString("utf8")).toBe("user=admin");
	});

	it("waits for a frame split across chunks", () => {
		const buf = frame({ payload: "0123456789" });
		const first = parseFrames(buf.subarray(0, 5));
		expect(first.frames).toHaveLength(0);
		expect(first.rest.length).toBe(5);
		const second = parseFrames(Buffer.concat([first.rest, buf.subarray(5)]));
		expect(second.frames).toHaveLength(1);
		expect(second.frames[0]?.payload.toString("utf8")).toBe("0123456789");
		expect(second.rest.length).toBe(0);
	});

	it("reads the 16-bit and 64-bit length forms", () => {
		const medium = Buffer.alloc(300, 0x61);
		const parsedMedium = parseFrames(frame({ payload: medium, mask: MASK }));
		expect(parsedMedium.frames[0]?.payload.length).toBe(300);
		// 64-bit form: force it by hand rather than allocating 64 KB
		const big = Buffer.from([0x82, 0x7f, 0, 0, 0, 0, 0, 0, 0, 4, 1, 2, 3, 4]);
		const parsedBig = parseFrames(big);
		expect(parsedBig.frames[0]?.payload.length).toBe(4);
		expect(parsedBig.frames[0]?.opcode).toBe(2);
	});

	it("reports reserved bits as an error instead of guessing", () => {
		const buf = Buffer.from([0x91, 0x00]); // rsv2 set
		const { frames, error } = parseFrames(buf);
		expect(frames).toHaveLength(0);
		expect(error).toMatch(/reserved bits/);
	});
});

/**
 * @param {{ deflate?: boolean, maxBytes?: number }} [opts]
 */
function reader(opts = {}) {
	/** @type {import("../engine/proxy/ws_history.js").WsMessage[]} */
	const messages = [];
	const history = new WsHistory({
		...opts,
		onMessage: (m) => messages.push(m),
	});
	return { history, messages };
}

describe("websocket message history", () => {
	it("assembles a fragmented message", async () => {
		const { history, messages } = reader();
		history.add(
			"client_to_server",
			frame({ payload: "he", fin: false, mask: MASK }),
		);
		history.add(
			"client_to_server",
			frame({ opcode: 0, payload: "llo", fin: true, mask: MASK }),
		);
		await history.settled();
		expect(messages).toHaveLength(1);
		expect(messages[0]?.opcode).toBe(1);
		expect(messages[0]?.payload.toString("utf8")).toBe("hello");
		expect(messages[0]?.direction).toBe("client_to_server");
	});

	it("delivers control frames as-is and keeps message order", async () => {
		const { history, messages } = reader();
		history.add("server_to_client", frame({ payload: "first" }));
		history.add("server_to_client", frame({ opcode: 9, payload: "ping" }));
		history.add("server_to_client", frame({ payload: "second" }));
		await history.settled();
		expect(messages.map((m) => m.payload.toString("utf8"))).toEqual([
			"first",
			"ping",
			"second",
		]);
		expect(messages[1]?.opcode).toBe(9);
	});

	it("inflates permessage-deflate payloads with context takeover", async () => {
		// one persistent deflate stream across two messages, like a server
		// that does not send server_no_context_takeover. A sender strips the
		// trailing sync-flush marker (RFC 7692) — the reader puts it back.
		const deflater = createDeflateRaw({ flush: zlibConstants.Z_SYNC_FLUSH });
		/** @type {Buffer[]} */
		const out = [];
		deflater.on("data", (c) => out.push(/** @type {Buffer} */ (c)));
		/** @param {string} text */
		const compress = (text) =>
			new Promise((resolve) => {
				const before = out.length;
				deflater.write(Buffer.from(text, "utf8"), () => {
					const all = Buffer.concat(out.slice(before));
					resolve(all.subarray(0, all.length - DEFLATE_TAIL.length));
				});
			});

		const { history, messages } = reader({ deflate: true });
		history.add(
			"server_to_client",
			frame({ payload: await compress("hello "), rsv1: true }),
		);
		history.add(
			"server_to_client",
			frame({ payload: await compress("world"), rsv1: true }),
		);
		await history.settled();
		deflater.close();
		expect(messages.map((m) => m.payload.toString("utf8"))).toEqual([
			"hello ",
			"world",
		]);
		expect(messages.every((m) => m.note === null)).toBe(true);
	});

	it("inflates permessage-deflate without context takeover too", async () => {
		const compress = (/** @type {string} */ text) => {
			const full = deflateRawSync(Buffer.from(text, "utf8"), {
				finishFlush: zlibConstants.Z_SYNC_FLUSH,
			});
			return full.subarray(0, full.length - DEFLATE_TAIL.length);
		};
		const { history, messages } = reader({ deflate: true });
		history.add(
			"server_to_client",
			frame({ payload: compress("a"), rsv1: true }),
		);
		history.add(
			"server_to_client",
			frame({ payload: compress("b"), rsv1: true }),
		);
		await history.settled();
		expect(messages.map((m) => m.payload.toString("utf8"))).toEqual(["a", "b"]);
	});

	it("notes a compressed payload when the extension was not negotiated", async () => {
		const { history, messages } = reader({ deflate: false });
		history.add(
			"server_to_client",
			frame({ payload: Buffer.from([0x01, 0x02]), rsv1: true }),
		);
		await history.settled();
		expect(messages[0]?.note).toMatch(/not negotiated/);
	});

	it("caps a huge payload and says so", async () => {
		const { history, messages } = reader({ maxBytes: 8 });
		history.add("server_to_client", frame({ payload: "0123456789abcdef" }));
		await history.settled();
		expect(messages[0]?.payload.length).toBe(8);
		expect(messages[0]?.size).toBe(16);
		expect(messages[0]?.note).toMatch(/truncated at 8 bytes/);
	});

	it("bounds permessage-deflate output instead of buffering a bomb", async () => {
		const full = deflateRawSync(Buffer.alloc(1024, 0x61), {
			finishFlush: zlibConstants.Z_SYNC_FLUSH,
		});
		const compressed = full.subarray(0, full.length - DEFLATE_TAIL.length);
		const { history, messages } = reader({ deflate: true, maxBytes: 16 });
		history.add("server_to_client", frame({ payload: compressed, rsv1: true }));
		await history.settled();
		expect(messages[0]?.note).toMatch(/max-output-length/);
	});

	it("stops cleanly on a corrupt stream instead of throwing", async () => {
		const { history, messages } = reader();
		// a fin continuation frame with no start frame before it
		history.add("client_to_server", Buffer.from([0x80, 0x00]));
		history.add("client_to_server", frame({ payload: "after", mask: MASK }));
		await history.settled();
		expect(messages).toHaveLength(1);
		expect(messages[0]?.note).toMatch(/continuation frame without a start/);
	});
});
