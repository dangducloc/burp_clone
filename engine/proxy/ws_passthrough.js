import { connectionWants, findHeader } from "../http/model.js";
import { findHeadEnd } from "../http/parser.js";

/**
 * Whether the 101 response negotiated permessage-deflate. The proxy does not
 * touch the extension header — it only needs to know how to read the frames
 * that follow, because a compressed payload is not readable text.
 * @param {Buffer | null} resHead
 * @returns {boolean}
 */
export function negotiatedDeflate(resHead) {
	if (resHead === null) return false;
	for (const line of resHead.toString("latin1").split("\r\n")) {
		if (/^sec-websocket-extensions:/i.test(line)) {
			return /permessage-deflate/i.test(line);
		}
	}
	return false;
}

/**
 * Whether a parsed request asks for a WebSocket upgrade. When true, the
 * exchange becomes a byte-for-byte raw tunnel once the 101 response head has
 * been seen, and its frames are read for History (`ws_history.js`).
 * @param {import("../http/model.js").HttpHead} req
 * @returns {boolean}
 */
export function isWebSocketUpgrade(req) {
	if (!connectionWants(req.headers, "upgrade")) return false;
	const upgrade = findHeader(req.headers, "upgrade");
	if (upgrade === null) return false;
	return upgrade
		.toLowerCase()
		.split(",")
		.map((t) => t.trim())
		.includes("websocket");
}

/**
 * Removes the `Sec-WebSocket-Extensions` header from an upgrade request so the
 * origin negotiates plain frames (`--ws-no-deflate` opt-in, Phase 5). The
 * stored request head stays original; the caller marks the flow
 * `reconstructed` when `stripped` is true.
 * @param {Buffer} message - request bytes (head + body)
 * @returns {{ bytes: Buffer, stripped: boolean }}
 */
export function stripWebSocketExtensions(message) {
	const headEnd = findHeadEnd(message);
	if (headEnd === -1) return { bytes: message, stripped: false };
	const rawHead = message.toString("latin1", 0, headEnd);
	// findHeadEnd includes the blank-line terminator; strip it before split
	const eol = rawHead.endsWith("\r\n\r\n")
		? "\r\n"
		: rawHead.endsWith("\n\n")
			? "\n"
			: null;
	if (eol === null) return { bytes: message, stripped: false };
	const lines = rawHead.slice(0, -eol.length * 2).split(eol);
	const kept = lines.filter(
		(line) => !/^sec-websocket-extensions:/i.test(line),
	);
	if (kept.length === lines.length) return { bytes: message, stripped: false };
	const body = message.subarray(headEnd);
	return {
		bytes: Buffer.concat([
			Buffer.from(`${kept.join(eol)}${eol}${eol}`, "latin1"),
			body,
		]),
		stripped: true,
	};
}
