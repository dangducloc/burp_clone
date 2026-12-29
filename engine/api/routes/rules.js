// Engine API routes: rules. Split out of rest.js so no file crosses the
// 400-line rule. Registered by createApiApp with the shared deps object.
import {
	addRule,
	deleteRule,
	listRules,
	setRuleEnabled,
} from "../../store/repo.js";
import {
	INTERCEPT_FORWARD,
	INTERCEPT_TOGGLE,
	RULE_INPUT,
	RULE_PATCH,
} from "../rest_schemas.js";

/**
 * @param {import("fastify").FastifyInstance} app
 * @param {import("./index.js").RouteDeps} deps
 */
export function registerRulesRoutes(app, deps) {
	const { opts } = deps;

	app.get("/v1/rules", async () => ({ rules: listRules(opts.db) }));

	app.post("/v1/rules", async (request, reply) => {
		const parsed = RULE_INPUT.safeParse(request.body);
		if (!parsed.success) {
			return reply
				.code(400)
				.send({ error: "invalid-rule", message: parsed.error.message });
		}
		const id = addRule(opts.db, {
			target: parsed.data.target,
			regex: parsed.data.regex,
			replacement: parsed.data.replacement,
		});
		return reply.code(201).send({ id });
	});

	app.patch("/v1/rules/:id", async (request, reply) => {
		const id = Number(/** @type {any} */ (request.params).id);
		const parsed = RULE_PATCH.safeParse(request.body);
		if (!Number.isInteger(id) || id <= 0 || !parsed.success) {
			return reply.code(400).send({ error: "invalid-request" });
		}
		const ok = setRuleEnabled(opts.db, id, parsed.data.enabled);
		if (!ok) return reply.code(404).send({ error: "not-found" });
		return { id, enabled: parsed.data.enabled };
	});

	app.delete("/v1/rules/:id", async (request, reply) => {
		const id = Number(/** @type {any} */ (request.params).id);
		if (!Number.isInteger(id) || id <= 0) {
			return reply.code(400).send({ error: "invalid-id" });
		}
		const ok = deleteRule(opts.db, id);
		if (!ok) return reply.code(404).send({ error: "not-found" });
		return { deleted: 1 };
	});

	if (opts.intercept !== null && opts.intercept !== undefined) {
		const queue = opts.intercept;
		app.get("/v1/intercept", async () => ({
			enabled: queue.enabled,
			ws_enabled: queue.wsEnabled ?? false,
			items: queue.list(),
		}));

		app.put("/v1/intercept/enabled", async (request, reply) => {
			const parsed = INTERCEPT_TOGGLE.safeParse(request.body);
			if (!parsed.success) {
				return reply.code(400).send({ error: "invalid-request" });
			}
			queue.setEnabled(parsed.data.enabled);
			return { enabled: queue.enabled };
		});

		app.put("/v1/intercept/ws/enabled", async (request, reply) => {
			const parsed = INTERCEPT_TOGGLE.safeParse(request.body);
			if (!parsed.success) {
				return reply.code(400).send({ error: "invalid-request" });
			}
			queue.setWsEnabled(parsed.data.enabled);
			return { ws_enabled: queue.wsEnabled };
		});

		app.get("/v1/intercept/:id", async (request, reply) => {
			const id = Number(/** @type {any} */ (request.params).id);
			const item = queue.get(id);
			if (item === undefined) {
				return reply.code(404).send({ error: "not-found" });
			}
			return {
				item: {
					id: item.id,
					kind: item.kind,
					meta: item.meta,
					opcode:
						item.kind === "ws_message" && typeof item.meta.opcode === "number"
							? item.meta.opcode
							: null,
					raw_b64: item.raw.toString("base64"),
				},
			};
		});

		app.post("/v1/intercept/:id/forward", async (request, reply) => {
			const id = Number(/** @type {any} */ (request.params).id);
			const parsed = INTERCEPT_FORWARD.safeParse(request.body ?? {});
			if (!Number.isInteger(id) || id <= 0 || !parsed.success) {
				return reply.code(400).send({ error: "invalid-request" });
			}
			const encoded = parsed.data.payload_b64 ?? parsed.data.raw_b64;
			const newRaw =
				encoded !== undefined ? Buffer.from(encoded, "base64") : null;
			const ok = queue.forward(id, newRaw);
			if (!ok) return reply.code(404).send({ error: "not-found" });
			return { forwarded: 1 };
		});

		app.post("/v1/intercept/:id/drop", async (request, reply) => {
			const id = Number(/** @type {any} */ (request.params).id);
			if (!Number.isInteger(id) || id <= 0) {
				return reply.code(400).send({ error: "invalid-id" });
			}
			const ok = queue.drop(id);
			if (!ok) return reply.code(404).send({ error: "not-found" });
			return { dropped: 1 };
		});
	}
}
