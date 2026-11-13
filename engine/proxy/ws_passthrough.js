import { connectionWants, findHeader } from "../http/model.js";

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
