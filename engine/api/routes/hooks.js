// Engine API routes: hooks. Split out of rest.js so no file crosses the
// 400-line rule. Registered by createApiApp with the shared deps object.
import { HookRegistry } from "../../pipeline/hooks.js";
import { HOOK_INPUT, HOOK_PATCH } from "../rest_serialize.js";

/**
 * @param {import("fastify").FastifyInstance} app
 * @param {import("./index.js").RouteDeps} deps
 */
export function registerHookRoutes(app, deps) {
	const { hooks } = deps;

	/**
	 * @param {ReturnType<HookRegistry["add"]>} h
	 */
	const serializeHook = (h) => ({
		id: h.id,
		name: h.name,
		event: h.event,
		url: h.url,
		include_body: h.includeBody,
		redact_secrets: h.redactSecrets,
		max_bytes: h.maxBytes,
		timeout_ms: h.timeoutMs,
		enabled: h.enabled,
	});

	app.get("/v1/hooks", async () => {
		return { hooks: hooks.list().map(serializeHook) };
	});

	app.post("/v1/hooks", async (request, reply) => {
		const parsed = HOOK_INPUT.safeParse(request.body);
		if (!parsed.success) {
			return reply
				.code(400)
				.send({ error: "invalid-request", message: parsed.error.message });
		}
		const {
			name,
			event,
			url,
			include_body,
			redact_secrets,
			max_bytes,
			timeout_ms,
			enabled,
		} = parsed.data;
		const hook = hooks.add({
			name,
			event,
			url,
			...(include_body !== undefined ? { includeBody: include_body } : {}),
			...(redact_secrets !== undefined
				? { redactSecrets: redact_secrets }
				: {}),
			...(max_bytes !== undefined ? { maxBytes: max_bytes } : {}),
			...(timeout_ms !== undefined ? { timeoutMs: timeout_ms } : {}),
			...(enabled !== undefined ? { enabled } : {}),
		});
		return reply.code(201).send(serializeHook(hook));
	});

	app.patch("/v1/hooks/:id", async (request, reply) => {
		const id = Number(/** @type {any} */ (request.params).id);
		if (!Number.isInteger(id) || id <= 0) {
			return reply.code(400).send({ error: "invalid-id" });
		}
		const parsed = HOOK_PATCH.safeParse(request.body);
		if (!parsed.success) {
			return reply
				.code(400)
				.send({ error: "invalid-request", message: parsed.error.message });
		}
		const d = parsed.data;
		const updated = hooks.update(id, {
			...(d.name !== undefined ? { name: d.name } : {}),
			...(d.event !== undefined ? { event: d.event } : {}),
			...(d.url !== undefined ? { url: d.url } : {}),
			...(d.include_body !== undefined ? { includeBody: d.include_body } : {}),
			...(d.redact_secrets !== undefined
				? { redactSecrets: d.redact_secrets }
				: {}),
			...(d.max_bytes !== undefined ? { maxBytes: d.max_bytes } : {}),
			...(d.timeout_ms !== undefined ? { timeoutMs: d.timeout_ms } : {}),
			...(d.enabled !== undefined ? { enabled: d.enabled } : {}),
		});
		if (updated === undefined) {
			return reply.code(404).send({ error: "not-found" });
		}
		return serializeHook(updated);
	});

	app.delete("/v1/hooks/:id", async (request, reply) => {
		const id = Number(/** @type {any} */ (request.params).id);
		if (!Number.isInteger(id) || id <= 0) {
			return reply.code(400).send({ error: "invalid-id" });
		}
		return hooks.remove(id)
			? { ok: true }
			: reply.code(404).send({ error: "not-found" });
	});
}
