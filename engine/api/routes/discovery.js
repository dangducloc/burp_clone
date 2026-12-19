// Browser-backed SPA discovery. The composition root owns browser launching;
// this route only validates and delegates to the engine-owned capability.
import { capabilityError } from "../capability.js";
import { DISCOVERY_SPA } from "../discovery_schemas.js";

/** @param {import("fastify").FastifyInstance} app @param {import("./index.js").RouteDeps} deps */
export function registerDiscoveryRoutes(app, deps) {
	const { opts } = deps;

	app.post("/v1/discovery/spa", async (request, reply) => {
		const discovery = opts.browser?.discovery;
		if (discovery === undefined) {
			// typed capability error (Stage 0.6) — the same vocabulary the MCP
			// tools use, replacing the legacy `discovery-not-configured` string
			return reply
				.code(503)
				.send(
					capabilityError(
						"run bc serve",
						"SPA discovery needs the engine's browser capability; start the engine with `bc serve`",
					),
				);
		}
		const parsed = DISCOVERY_SPA.safeParse(request.body);
		if (!parsed.success) {
			return reply
				.code(400)
				.send({ error: "invalid-discovery", message: parsed.error.message });
		}
		try {
			return await discovery({
				targetUrl: parsed.data.target_url,
				maxPages: parsed.data.max_pages,
				maxRequests: parsed.data.max_requests,
				timeoutMs: parsed.data.timeout_ms,
				...(parsed.data.case_id !== undefined
					? { caseId: parsed.data.case_id }
					: {}),
				actor: "user",
			});
		} catch (err) {
			return reply.code(502).send({
				error: "discovery-failed",
				message: err instanceof Error ? err.message : String(err),
			});
		}
	});
}
