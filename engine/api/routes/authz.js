// Explicit authorization comparison runs. No header value from the request
// body is echoed back; role names and flow ids are the durable surface.
import { runAuthzMatrix } from "../../authz/manager.js";
import { AUTHZ_MATRIX } from "../authz_schemas.js";
import { sendFailure } from "../rest_serialize.js";

/** @param {import("fastify").FastifyInstance} app @param {import("./index.js").RouteDeps} deps */
export function registerAuthzRoutes(app, deps) {
	const { opts, hooks } = deps;

	app.post("/v1/authz/matrix", async (request, reply) => {
		const parsed = AUTHZ_MATRIX.safeParse(request.body);
		if (!parsed.success) {
			return reply
				.code(400)
				.send({ error: "invalid-matrix", message: parsed.error.message });
		}
		try {
			return await runAuthzMatrix(opts.db, opts.blobStore ?? null, {
				baselineFlowId: parsed.data.baseline_flow_id,
				roles: parsed.data.roles,
				...(parsed.data.case_id !== undefined
					? { caseId: parsed.data.case_id }
					: {}),
				actor: "user",
				timeoutMs: parsed.data.timeout_ms,
				hooks,
			});
		} catch (err) {
			return sendFailure(reply, err);
		}
	});
}
