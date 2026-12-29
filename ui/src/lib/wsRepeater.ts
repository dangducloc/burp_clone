// WS Repeater API client (Stage 5.3) — split out of api.ts so it stays under
// the 400-line rule. Operator-only endpoints; frames are read back through
// the flow's WS rows (GET /v1/flows/:id/ws), never streamed.
import { get, send } from "./http";
import type { WsMessage } from "./types";

/** One live operator socket, as GET /v1/ws-repeater/sessions reports it. */
export interface WsSession {
	id: number;
	flow_id: number;
	scheme: string;
	host: string;
	port: number;
	path: string;
	state: string;
	frames: number;
	opened_at_ms: number;
}

export interface WsOpenResult {
	session: WsSession;
}

export type WsSendOpcode = "text" | "binary" | "ping" | "pong" | "close";

/**
 * Encodes composer text into the base64 the engine expects. Text frames are
 * UTF-8 first; binary frames treat each charCode as one byte (the same
 * latin1 convention the request editors use, so edits round-trip).
 * @param {WsSendOpcode} opcode
 * @param {string} text
 * @returns {string}
 */
export function frameToB64(opcode: WsSendOpcode, text: string): string {
	let binary = "";
	if (opcode === "binary") {
		// latin1: each charCode is one byte, like the request editors
		for (let i = 0; i < text.length; i++) {
			binary += String.fromCharCode(text.charCodeAt(i) & 0xff);
		}
	} else {
		// text frames are UTF-8 on the wire
		for (const b of new TextEncoder().encode(text)) {
			binary += String.fromCharCode(b);
		}
	}
	return btoa(binary);
}

export const wsRepeaterApi = {
	listSessions: () =>
		get<{ sessions: WsSession[] }>("/v1/ws-repeater/sessions"),

	/** Opens a session from a recorded 101 flow (History's send-to action). */
	openFromFlow: (flowId: number) =>
		send<WsOpenResult>("POST", "/v1/ws-repeater/open", { flow_id: flowId }),

	/** Opens a session on an explicit ws/wss endpoint. */
	openExplicit: (target: {
		scheme: "ws" | "wss";
		host: string;
		port: number;
		path: string;
	}) => send<WsOpenResult>("POST", "/v1/ws-repeater/open", target),

	/** Sends one frame; the payload travels base64 (bytes are the truth). */
	sendFrame: (sessionId: number, opcode: WsSendOpcode, payloadB64: string) =>
		send<{ session: WsSession }>(
			"POST",
			`/v1/ws-repeater/sessions/${sessionId}/send`,
			{
				opcode,
				...(opcode === "text" || opcode === "binary"
					? { payload_b64: payloadB64 }
					: {}),
			},
		),

	/** Starts the close handshake (RFC 6455 code, default 1000). */
	closeSession: (sessionId: number, code?: number) =>
		send<{ session: WsSession }>(
			"POST",
			`/v1/ws-repeater/sessions/${sessionId}/close`,
			{ ...(code === undefined ? {} : { code }) },
		),
};

/** The frames of the session's flow, in wire order. */
export function sessionFrames(flowId: number): Promise<{
	messages: WsMessage[];
	total: number;
}> {
	return get(`/v1/flows/${flowId}/ws`);
}
