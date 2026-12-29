// Engine API routes: WS Repeater (Stage 5.3). Split out of rest.js so no file
// crosses the 400-line rule. Operator-only: every route sits behind the same
// bearer auth as the rest of /v1, and no MCP tool maps to these endpoints
// (the all-tools guard pins the list).
import {
	FrozenError,
	InvalidRequestError,
	OutOfScopeError,
} from "../../pipeline/sender.js";
import {
	OPCODE_BINARY,
	OPCODE_CLOSE,
	OPCODE_PING,
	OPCODE_PONG,
	OPCODE_TEXT,
} from "../../proxy/ws_codec.js";
import { getFlow } from "../../store/repo.js";
import {
	WsHandshakeError,
	WsRepeaterManager,
} from "../../tools/ws_repeater/index.js";
import { sendFailure } from "../rest_serialize.js";
import {
	WS_REPEATER_CLOSE,
	WS_REPEATER_OPEN,
	WS_REPEATER_SEND,
} from "../ws_repeater_schemas.js";

/** REST opcode names → RFC 6455 opcodes. */
const SEND_OPCODES = {
	text: OPCODE_TEXT,
	binary: OPCODE_BINARY,
	ping: OPCODE_PING,
	pong: OPCODE_PONG,
	close: OPCODE_CLOSE,
};

/**
 * @param {import("fastify").FastifyInstance} app
 * @param {import("./index.js").RouteDeps} deps
 */
export function registerWsRepeaterRoutes(app, deps) {
	const { opts, wsRepeater } = deps;
	const manager =
		wsRepeater ??
		new WsRepeaterManager({ db: opts.db, blobStore: opts.blobStore ?? null });

	app.get("/v1/ws-repeater/sessions", async () => ({
		sessions: manager.list(),
	}));

	app.post("/v1/ws-repeater/open", async (request, reply) => {
		const parsed = WS_REPEATER_OPEN.safeParse(request.body);
		if (!parsed.success) {
			return reply
				.code(400)
				.send({ error: "invalid-request", message: parsed.error.message });
		}
		const input = parsed.data;
		// Target resolution: a recorded 101 flow (History's "Send to WS
		// Repeater") or an explicit endpoint. The recorded flow's scheme maps
		// http/https → ws/wss; its req_head feeds the header preservation.
		let reqHead = null;
		/** @type {"ws" | "wss"} */
		let wsScheme;
		/** @type {string} */
		let host;
		/** @type {number} */
		let port;
		/** @type {string} */
		let path;
		if (input.flow_id !== undefined) {
			const flow = getFlow(opts.db, input.flow_id);
			if (flow === undefined) {
				return reply.code(404).send({ error: "not-found" });
			}
			if (flow.status !== 101) {
				return reply.code(422).send({
					error: "not-a-websocket-flow",
					message: `flow #${input.flow_id} has status ${flow.status ?? "null"}, not a 101 upgrade`,
				});
			}
			reqHead = flow.req_head;
			wsScheme = flow.scheme === "https" ? "wss" : "ws";
			host = flow.host;
			port = flow.port;
			path = flow.target;
		} else {
			wsScheme = /** @type {"ws" | "wss"} */ (input.scheme);
			host = /** @type {string} */ (input.host);
			port = input.port ?? (wsScheme === "wss" ? 443 : 80);
			path = input.path ?? "/";
		}
		try {
			const session = await manager.open({
				wsScheme,
				host,
				port,
				path,
				reqHead,
				headers: input.headers ?? null,
			});
			return reply.code(201).send({ session });
		} catch (err) {
			if (err instanceof OutOfScopeError) {
				// refused pre-socket — the origin never saw a connection
				return reply.code(403).send({
					error: "out-of-scope",
					host: err.target.host,
					port: err.target.port,
					path: err.target.path,
				});
			}
			if (err instanceof FrozenError) {
				return reply
					.code(423)
					.send({ error: "frozen", level: err.level, message: err.message });
			}
			if (err instanceof InvalidRequestError) {
				return reply
					.code(400)
					.send({ error: "invalid-request", message: err.message });
			}
			if (err instanceof WsHandshakeError) {
				// 502: the upstream refused/failed the upgrade; `status` is the
				// HTTP status it answered with, when there was one
				return reply
					.code(502)
					.send({ error: err.code, message: err.message, status: err.status });
			}
			return sendFailure(reply, err);
		}
	});

	app.post("/v1/ws-repeater/sessions/:id/send", async (request, reply) => {
		const id = Number(/** @type {any} */ (request.params).id);
		if (!Number.isInteger(id) || id <= 0) {
			return reply.code(400).send({ error: "invalid-id" });
		}
		const parsed = WS_REPEATER_SEND.safeParse(request.body);
		if (!parsed.success) {
			return reply
				.code(400)
				.send({ error: "invalid-request", message: parsed.error.message });
		}
		const session = manager.get(id);
		if (session === undefined) {
			return reply.code(404).send({ error: "not-found" });
		}
		if (session.state !== "open") {
			return reply.code(422).send({
				error: "session-not-open",
				message: `session ${id} is ${session.state}`,
			});
		}
		const payload =
			parsed.data.payload_b64 === undefined
				? Buffer.alloc(0)
				: Buffer.from(parsed.data.payload_b64, "base64");
		try {
			return {
				session: manager.send(id, {
					opcode: SEND_OPCODES[parsed.data.opcode],
					payload,
				}),
			};
		} catch (err) {
			if (err instanceof InvalidRequestError) {
				return reply
					.code(400)
					.send({ error: "invalid-request", message: err.message });
			}
			return sendFailure(reply, err);
		}
	});

	app.post("/v1/ws-repeater/sessions/:id/close", async (request, reply) => {
		const id = Number(/** @type {any} */ (request.params).id);
		if (!Number.isInteger(id) || id <= 0) {
			return reply.code(400).send({ error: "invalid-id" });
		}
		const parsed = WS_REPEATER_CLOSE.safeParse(request.body ?? {});
		if (!parsed.success) {
			return reply
				.code(400)
				.send({ error: "invalid-request", message: parsed.error.message });
		}
		const session = manager.get(id);
		if (session === undefined) {
			return reply.code(404).send({ error: "not-found" });
		}
		if (session.state !== "open") {
			return reply.code(422).send({
				error: "session-not-open",
				message: `session ${id} is ${session.state}`,
			});
		}
		try {
			return { session: manager.close(id, parsed.data.code ?? 1000) };
		} catch (err) {
			if (err instanceof InvalidRequestError) {
				return reply
					.code(400)
					.send({ error: "invalid-request", message: err.message });
			}
			return sendFailure(reply, err);
		}
	});
}
