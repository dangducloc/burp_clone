import { connectionWants, findHeader } from "../http/model.js";

/**
 * Whether a parsed request asks for a WebSocket upgrade. When true, the
 * exchange becomes a byte-for-byte raw tunnel once the 101 response head has
 * been seen (per plan: WebSocket passthrough, no history yet).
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
