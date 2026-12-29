import { createDeflateRaw, constants as zlibConstants } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import {
	encodeFrame,
	OPCODE_BINARY,
	OPCODE_CLOSE,
	OPCODE_CONTINUATION,
	OPCODE_PING,
	OPCODE_TEXT,
} from "../engine/proxy/ws_codec.js";
import {
	WS_COMPRESSED_MUTATION,
	WS_GATE_BUFFER_OVERFLOW,
	WS_RULE_SKIPPED_OVERSIZED,
	WsGate,
} from "../engine/proxy/ws_gate.js";
import { parseFrames } from "../engine/proxy/ws_history.js";

const DEFLATE_TAIL = Buffer.from([0x00, 0x00, 0xff, 0xff]);
const MASK_A = () => Buffer.from([0x01, 0x02, 0x03, 0x04]);
const MASK_B = () => Buffer.from([0xaa, 0xbb, 0xcc, 0xdd]);

/**
 * @param {object} opts
 * @param {string} opts.text
 * @param {boolean} [opts.masked]
 * @param {(n: number) => Buffer} [opts.rng]
 */
function textFrame(opts) {
	return encodeFrame({
		opcode: OPCODE_TEXT,
		payload: Buffer.from(opts.text, "utf8"),
		masked: opts.masked ?? false,
		rng: opts.rng ?? MASK_A,
	});
}

/**
 * @param {"forward" | "drop"} action
 * @param {Buffer} raw
 * @returns {Promise<{ action: "forward" | "drop", raw: Buffer }>}
 */
function decision(action, raw) {
	return Promise.resolve({ action, raw });
}

/** @param {any} [opts] */
function harness(opts = {}) {
	/** @type {Record<string, Buffer[]>} */
	const writes = { client_to_server: [], server_to_client: [] };
	/** @type {any[]} */
	const records = [];
	const gate = new WsGate({
		onWrite: (direction, bytes) => writes[direction].push(bytes),
		onRecord: (record) => records.push(record),
		...opts,
	});
	return { gate, writes, records };
}

/** @param {Buffer[]} parts */
function joined(parts) {
	return Buffer.concat(parts);
}

/** @param {Buffer} bytes */
function parsed(bytes) {
	const out = parseFrames(bytes);
	expect(out.error).toBeNull();
	expect(out.rest.length).toBe(0);
	return out.frames;
}

/** @param {string} text @param {number} [opcode] */
function rule(text, opcode = 1) {
	return {
		target:
			opcode === 1
				? /** @type {const} */ ("ws_client_to_server")
				: /** @type {const} */ ("ws_server_to_client"),
		regex: text,
		replacement: "REDACTED",
		order_index: 1,
		enabled: /** @type {const} */ (1),
	};
}

describe("websocket gate: byte-exact passthrough", () => {
	it("forwards untouched messages byte-exact regardless of chunk boundaries", async () => {
		const c2s = Buffer.concat([
			textFrame({ text: "first", masked: true }),
			encodeFrame({
				opcode: OPCODE_BINARY,
				payload: Buffer.from([0, 1, 2, 255]),
				masked: true,
				rng: MASK_B,
			}),
		]);
		const s2c = Buffer.concat([
			textFrame({ text: "reply" }),
			encodeFrame({ opcode: OPCODE_PING, payload: Buffer.from("hi") }),
		]);

		for (const chunkSize of [c2s.length + s2c.length, 1, 3]) {
			const { gate, writes, records } = harness({ deflate: false });
			for (let i = 0; i < c2s.length; i += chunkSize) {
				gate.add("client_to_server", c2s.subarray(i, i + chunkSize));
			}
			for (let i = 0; i < s2c.length; i += chunkSize) {
				gate.add("server_to_client", s2c.subarray(i, i + chunkSize));
			}
			await gate.settled();
			expect(joined(writes.client_to_server).equals(c2s)).toBe(true);
			expect(joined(writes.server_to_client).equals(s2c)).toBe(true);
			expect(records).toHaveLength(4);
			expect(records.every((r) => r.disposition === "forwarded")).toBe(true);
			expect(records.every((r) => r.via === null)).toBe(true);
			expect(records.every((r) => r.originalPayload === null)).toBe(true);
		}
	});

	it("records control frames and never holds them", async () => {
		const hold = vi.fn(() => decision("forward", Buffer.from("x")));
		const { gate, writes, records } = harness({ hold });
		const ping = encodeFrame({
			opcode: OPCODE_PING,
			payload: Buffer.from("p"),
		});
		const close = encodeFrame({
			opcode: OPCODE_CLOSE,
			payload: Buffer.alloc(0),
		});
		gate.add("client_to_server", Buffer.concat([ping, close]));
		await gate.settled();
		expect(hold).not.toHaveBeenCalled();
		expect(
			joined(writes.client_to_server).equals(Buffer.concat([ping, close])),
		).toBe(true);
		expect(records.map((r) => r.opcode)).toEqual([OPCODE_PING, OPCODE_CLOSE]);
		expect(records.every((r) => r.disposition === "forwarded")).toBe(true);
	});

	it("fails open on malformed framing after forwarding the raw bytes", async () => {
		const { gate, writes, records } = harness();
		const bad = Buffer.from([0xf1, 0x00]); // RSV1+RSV2 set, invalid here
		const tail = Buffer.from([0x82, 0x01, 0x41]);
		gate.add("client_to_server", bad);
		gate.add("client_to_server", tail);
		await gate.settled();
		expect(
			joined(writes.client_to_server).equals(Buffer.concat([bad, tail])),
		).toBe(true);
		expect(String(records[0]?.note)).toContain("frame parse stopped");
	});
});

describe("websocket gate: intercept", () => {
	it("holds a message, forwards the original wire bytes untouched", async () => {
		/** @type {() => void} */
		let release = () => {};
		const original = textFrame({ text: "hello", masked: true });
		const hold = vi.fn(
			(/** @type {{ payload: Buffer }} */ message) =>
				new Promise((resolve) => {
					release = () => resolve(decision("forward", message.payload));
				}),
		);
		const { gate, writes, records } = harness({ hold });
		gate.add("client_to_server", original);
		await new Promise((r) => setTimeout(r, 10));
		expect(writes.client_to_server).toHaveLength(0);
		expect(hold).toHaveBeenCalledTimes(1);
		release();
		await gate.settled();
		expect(joined(writes.client_to_server).equals(original)).toBe(true);
		expect(records[0]?.disposition).toBe("forwarded");
		expect(records[0]?.via).toBeNull();
	});
	it("re-encodes edited client messages with a fresh mask, server unmasked", async () => {
		const c2s = textFrame({ text: "before", masked: true, rng: MASK_A });
		const s2c = textFrame({ text: "before" });
		const hold = () => decision("forward", Buffer.from("after"));
		const { gate, writes, records } = harness({ hold });
		gate.add("client_to_server", c2s);
		gate.add("server_to_client", s2c);
		await gate.settled();

		const clientOut = writes.client_to_server[0];
		expect(clientOut).toBeDefined();
		expect(clientOut[1] & 0x80).toBe(0x80);
		expect(clientOut.subarray(2, 6).equals(MASK_A())).toBe(false);
		const clientFrames = parsed(clientOut);
		expect(clientFrames).toHaveLength(1);
		expect(clientFrames[0]?.opcode).toBe(OPCODE_TEXT);
		expect(clientFrames[0]?.payload.toString()).toBe("after");

		const serverOut = writes.server_to_client[0];
		expect(serverOut[1] & 0x80).toBe(0);
		const serverFrames = parsed(serverOut);
		expect(serverFrames[0]?.payload.toString()).toBe("after");

		const cRecord = records.find((r) => r.direction === "client_to_server");
		expect(cRecord.disposition).toBe("edited");
		expect(cRecord.via).toBe("intercept");
		expect(cRecord.originalPayload.toString()).toBe("before");
		expect(cRecord.payload.toString()).toBe("after");
		expect(cRecord.size).toBe(5);
	});

	it("drops a message without writing bytes and keeps later messages", async () => {
		const first = textFrame({ text: "drop-me", masked: true });
		const second = textFrame({ text: "keep-me", masked: true });
		let call = 0;
		const { gate, writes, records } = harness({
			hold: (/** @type {any} */ message) => {
				call += 1;
				if (call === 1) {
					return Promise.resolve({ action: "drop", raw: message.payload });
				}
				return Promise.resolve({ action: "forward", raw: message.payload });
			},
		});
		gate.add("client_to_server", Buffer.concat([first, second]));
		await gate.settled();
		const outFrames = parsed(joined(writes.client_to_server));
		expect(outFrames).toHaveLength(1);
		expect(outFrames[0]?.payload.toString()).toBe("keep-me");
		expect(records[0]?.disposition).toBe("dropped");
		expect(records[0]?.via).toBe("intercept");
		expect(records[0]?.originalPayload.toString()).toBe("drop-me");
		expect(records[1]?.disposition).toBe("forwarded");
	});

	it("queues later messages in the held direction behind it, opposite direction independent", async () => {
		/** @type {(v: any) => void} */
		let resolveHold = () => {};
		const first = textFrame({ text: "first", masked: true });
		const second = textFrame({ text: "second", masked: true });
		const reply = textFrame({ text: "reply" });
		let holds = 0;
		const { gate, writes } = harness({
			hold: (/** @type {any} */ message) => {
				if (message.direction !== "client_to_server") {
					return Promise.resolve({ action: "forward", raw: message.payload });
				}
				holds += 1;
				if (holds > 1) {
					return Promise.resolve({ action: "forward", raw: message.payload });
				}
				return new Promise((resolve) => {
					resolveHold = resolve;
				});
			},
		});
		gate.add("client_to_server", first);
		gate.add("client_to_server", second);
		gate.add("server_to_client", reply);
		await new Promise((r) => setTimeout(r, 10));
		expect(writes.client_to_server).toHaveLength(0);
		expect(joined(writes.server_to_client).equals(reply)).toBe(true);
		resolveHold({ action: "forward", raw: Buffer.from("first") });
		await gate.settled();
		const frames = parsed(joined(writes.client_to_server));
		expect(frames.map((f) => f.payload.toString())).toEqual([
			"first",
			"second",
		]);
	});

	it("keeps untouched fragmented messages byte-exact with an interleaved ping", async () => {
		const frag1 = encodeFrame({
			opcode: OPCODE_TEXT,
			payload: Buffer.from("hel"),
			fin: false,
			masked: true,
		});
		const ping = encodeFrame({
			opcode: OPCODE_PING,
			payload: Buffer.from("p"),
		});
		const frag2 = encodeFrame({
			opcode: OPCODE_CONTINUATION,
			payload: Buffer.from("lo"),
			fin: true,
			masked: true,
		});
		const stream = Buffer.concat([frag1, ping, frag2]);
		const { gate, writes, records } = harness();
		for (const byte of stream) {
			gate.add("client_to_server", Buffer.from([byte]));
		}
		await gate.settled();
		expect(joined(writes.client_to_server).equals(stream)).toBe(true);
		expect(records.map((r) => r.opcode)).toEqual([OPCODE_PING, OPCODE_TEXT]);
		expect(records[1]?.payload.toString()).toBe("hello");
	});

	it("collapses an edited fragmented message into one frame and keeps controls", async () => {
		const frag1 = encodeFrame({
			opcode: OPCODE_TEXT,
			payload: Buffer.from("hel"),
			fin: false,
			masked: true,
			rng: MASK_A,
		});
		const ping = encodeFrame({
			opcode: OPCODE_PING,
			payload: Buffer.from("p"),
		});
		const frag2 = encodeFrame({
			opcode: OPCODE_CONTINUATION,
			payload: Buffer.from("lo"),
			fin: true,
			masked: true,
			rng: MASK_B,
		});
		const { gate, writes } = harness({
			hold: () =>
				Promise.resolve({ action: "forward", raw: Buffer.from("done") }),
		});
		gate.add("client_to_server", Buffer.concat([frag1, ping, frag2]));
		await gate.settled();
		const out = joined(writes.client_to_server);
		const frames = parsed(out);
		expect(frames).toHaveLength(2);
		expect(frames[0]?.opcode).toBe(OPCODE_PING);
		expect(frames[1]?.opcode).toBe(OPCODE_TEXT);
		expect(frames[1]?.payload.toString()).toBe("done");
		expect(frames[1]?.fin).toBe(true);
	});
});

describe("websocket gate: rules and limits", () => {
	it("rewrites in-scope payloads with WS rules and records the original", async () => {
		const input = textFrame({ text: "token=secret", masked: true });
		const { gate, writes, records } = harness({
			inScope: true,
			rules: [rule("secret")],
		});
		gate.add("client_to_server", input);
		gate.add("server_to_client", textFrame({ text: "secret" }));
		await gate.settled();
		const frames = parsed(joined(writes.client_to_server));
		expect(frames[0]?.payload.toString()).toBe("token=REDACTED");
		const serverOut = parsed(joined(writes.server_to_client));
		expect(serverOut[0]?.payload.toString()).toBe("secret");
		expect(records[0]?.disposition).toBe("edited");
		expect(records[0]?.via).toBe("rule");
		expect(records[0]?.originalPayload.toString()).toBe("token=secret");
		expect(records[1]?.disposition).toBe("forwarded");
		expect(records[1]?.via).toBeNull();

		const outOfScope = harness({ inScope: false, rules: [rule("secret")] });
		outOfScope.gate.add("client_to_server", input);
		await outOfScope.gate.settled();
		expect(joined(outOfScope.writes.client_to_server).equals(input)).toBe(true);
		expect(outOfScope.records[0]?.disposition).toBe("forwarded");
	});

	it("records oversized-rule skips and buffer overflow refusals without mutation", async () => {
		const big = encodeFrame({
			opcode: OPCODE_BINARY,
			payload: Buffer.alloc(1_000_001, 0x41),
			masked: false,
		});
		const skipped = harness({ inScope: true, rules: [rule("A", 2)] });
		skipped.gate.add("server_to_client", big);
		await skipped.gate.settled();
		expect(skipped.writes.server_to_client[0]?.equals(big)).toBe(true);
		expect(String(skipped.records[0]?.note)).toContain(
			WS_RULE_SKIPPED_OVERSIZED,
		);

		const message = textFrame({ text: "0123456789abcdef", masked: true });
		let holdCalls = 0;
		const overflow = harness({
			maxPendingBytes: 8,
			hold: () => {
				holdCalls += 1;
				return Promise.resolve({ action: "forward", raw: Buffer.alloc(0) });
			},
		});
		overflow.gate.add("client_to_server", message);
		await overflow.gate.settled();
		expect(holdCalls).toBe(0);
		expect(joined(overflow.writes.client_to_server).equals(message)).toBe(true);
		expect(overflow.records[0]?.note).toBe(WS_GATE_BUFFER_OVERFLOW);
	});

	it("caps stored payloads and original payloads at maxBytes", async () => {
		const { gate, records } = harness({
			maxBytes: 4,
			hold: () =>
				Promise.resolve({ action: "forward", raw: Buffer.from("edited!!") }),
		});
		gate.add("server_to_client", textFrame({ text: "0123456789" }));
		await gate.settled();
		expect(records[0]?.size).toBe(8);
		expect(records[0]?.payload.toString()).toBe("edit");
		expect(records[0]?.originalPayload.length).toBe(4);
		expect(String(records[0]?.note)).toContain("truncated at 4 bytes");
	});
});

describe("websocket gate: permessage-deflate refusal", () => {
	async function compressPair() {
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
		const first = await compress("hello ");
		const second = await compress("world");
		deflater.close();
		return { first, second };
	}

	it("inflates for inspection but refuses mutation with typed note", async () => {
		const { first, second } = await compressPair();
		const frame1 = encodeFrame({
			opcode: OPCODE_TEXT,
			payload: first,
			rsv1: true,
		});
		const frame2 = encodeFrame({
			opcode: OPCODE_TEXT,
			payload: second,
			rsv1: true,
		});
		const hold = vi.fn(() => decision("drop", Buffer.alloc(0)));
		const { gate, writes, records } = harness({ deflate: true, hold });
		gate.add("server_to_client", Buffer.concat([frame1, frame2]));
		await gate.settled();
		expect(hold).not.toHaveBeenCalled();
		expect(
			joined(writes.server_to_client).equals(Buffer.concat([frame1, frame2])),
		).toBe(true);
		expect(records.map((r) => r.payload.toString())).toEqual([
			"hello ",
			"world",
		]);
		expect(records.every((r) => r.disposition === "forwarded")).toBe(true);
		expect(
			records.every((r) => String(r.note).includes(WS_COMPRESSED_MUTATION)),
		).toBe(true);
	});
});
