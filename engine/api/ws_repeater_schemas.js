// Zod schemas for the WS Repeater routes (Stage 5.3). Split out of
// rest_schemas.js so no file crosses the 400-line rule; ADR-4: zod stays the
// schema source.
import { z } from "zod";

/**
 * One header edit for the rebuilt upgrade request. Matching is
 * case-insensitive; a value of "" removes the header from the handshake.
 */
export const WS_REPEATER_HEADER = z.object({
	name: z
		.string()
		.min(1)
		.max(256)
		.regex(/^[!-9;-~]+$/, "header name must be a token (no colon, no spaces)"),
	value: z
		.string()
		.max(4096)
		.regex(/^[^\r\n]*$/, "header value must not carry line breaks"),
});

/**
 * Opens a session: either from a recorded 101 flow (the recorded handshake's
 * application headers are preserved, Sec-WebSocket-Key regenerated) or from
 * an explicit ws/wss endpoint.
 */
export const WS_REPEATER_OPEN = z
	.object({
		flow_id: z.number().int().positive().optional(),
		scheme: z.enum(["ws", "wss"]).optional(),
		host: z.string().min(1).max(253).optional(),
		port: z.number().int().min(1).max(65535).optional(),
		path: z
			.string()
			.max(2048)
			.regex(/^[\x21-\x7e]*$/, "path must be printable ASCII without spaces")
			.optional(),
		headers: z.array(WS_REPEATER_HEADER).max(32).optional(),
	})
	.strict()
	.refine(
		(input) =>
			input.flow_id !== undefined ||
			(input.scheme !== undefined && input.host !== undefined),
		{ message: "open needs flow_id, or scheme + host (+ port, path)" },
	);

/** One operator frame. Data frames carry payload_b64; control frames may not. */
export const WS_REPEATER_SEND = z
	.object({
		opcode: z.enum(["text", "binary", "ping", "pong", "close"]).default("text"),
		payload_b64: z
			.string()
			.max(4 * 1024 * 1024)
			.optional(),
	})
	.strict();

export const WS_REPEATER_CLOSE = z
	.object({ code: z.number().int().min(1000).max(4999).optional() })
	.strict();
