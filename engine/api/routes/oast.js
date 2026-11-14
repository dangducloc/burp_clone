// Engine API routes: oast. Split out of rest.js so no file crosses the
// 400-line rule. Registered by createApiApp with the shared deps object.
import {
	OAST_INTERACTIONS_QUERY,
	OAST_LIST_QUERY,
	OAST_PAYLOAD_INPUT,
} from "../rest_schemas.js";
import { serializeOastInteraction } from "../rest_serialize.js";

/**
 * @param {import("fastify").FastifyInstance} app
 * @param {import("./index.js").RouteDeps} deps
 */
export function registerOastRoutes(app, deps) {
	const { oast } = deps;

	// --- backlog: OAST (out-of-band interactions) ---------------------
	app.post("/v1/oast/payloads", async (request, reply) => {
		const parsed = OAST_PAYLOAD_INPUT.safeParse(request.body ?? {});
		if (!parsed.success) {
			return reply
				.code(400)
				.send({ error: "invalid-request", message: parsed.error.message });
		}
		const payload = oast.createPayload({
			note: parsed.data.note,
			label: parsed.data.label,
			flowId: parsed.data.flow_id ?? null,
		});
		return reply.code(201).send({ payload });
	});

	app.get("/v1/oast/payloads", async (request) => {
		const parsed = OAST_LIST_QUERY.safeParse(request.query);
		const { limit, offset } = parsed.success
			? parsed.data
			: { limit: 100, offset: 0 };
		return {
			payloads: oast.listPayloads({ limit, offset }),
			base_url: oast.baseUrl,
		};
	});

	app.get("/v1/oast/interactions", async (request, reply) => {
		const parsed = OAST_INTERACTIONS_QUERY.safeParse(request.query);
		if (!parsed.success) {
			return reply.code(400).send({ error: "invalid-request" });
		}
		const rows = oast.listInteractions({
			...(parsed.data.token === undefined ? {} : { token: parsed.data.token }),
			limit: parsed.data.limit,
			offset: parsed.data.offset,
		});
		return {
			interactions: rows.map(serializeOastInteraction),
			total: rows.length,
		};
	});

	app.delete("/v1/oast/interactions", async () => ({
		cleared: oast.clearInteractions(),
	}));
}
