// Role profile routes (Phase 3 Stage 1.7).
//
// The operator surface for named role profiles. Values are WRITE-ONLY: the
// POST body carries them once, the encrypted store keeps them, and every
// response is metadata only (name, fingerprint, header count). The sender is
// the sole consumer of the values. Behind the ADR-27 auth hook (operator
// credential); there is no MCP tool that reads values.
import { z } from "zod";
import {
	deleteRole,
	listRoles,
	RoleError,
	setRole,
} from "../../authz/roles.js";

const ROLE_SET = z.object({
	name: z.string().trim().min(1).max(64),
	headers: z.record(z.string().min(1).max(128), z.string().max(8192)),
});

/** @param {import("fastify").FastifyInstance} app @param {import("./index.js").RouteDeps} deps */
export function registerRoleRoutes(app, deps) {
	const { opts } = deps;

	app.get("/v1/roles", async () => ({ roles: listRoles(opts.db) }));

	app.post("/v1/roles", async (request, reply) => {
		const parsed = ROLE_SET.safeParse(request.body);
		if (!parsed.success) {
			return reply.code(400).send({
				error: "invalid-request",
				message: parsed.error.message,
			});
		}
		try {
			// metadata only comes back — never the values that went in
			return { role: setRole(opts.db, parsed.data.name, parsed.data.headers) };
		} catch (err) {
			if (err instanceof RoleError) {
				return reply.code(400).send({ error: err.code, message: err.message });
			}
			throw err;
		}
	});

	app.delete("/v1/roles/:name", async (request, reply) => {
		const name = /** @type {{ params: { name: string } }} */ (request).params
			.name;
		try {
			const deleted = deleteRole(opts.db, name);
			if (!deleted) return reply.code(404).send({ error: "unknown-role" });
			return { deleted: true, name };
		} catch (err) {
			if (err instanceof RoleError) {
				return reply.code(400).send({ error: err.code, message: err.message });
			}
			throw err;
		}
	});
}
