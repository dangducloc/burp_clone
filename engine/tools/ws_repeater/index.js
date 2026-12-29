// WS Repeater (Stage 5.3) public API: a guarded, operator-only WebSocket
// client. One session = one flow (source `ws_repeater`); frames persist in
// `ws_message` and are read back through GET /v1/flows/:id/ws.

export {
	buildUpgradeRequest,
	connectTarget,
	verifyAccept,
	WsHandshakeError,
} from "./handshake.js";
export { WsRepeaterManager } from "./manager.js";
export { WsRepeaterSession } from "./session.js";
