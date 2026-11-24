// Engine API routes: reusable agent definitions selected by Chat sessions.
import { z } from "zod";
import {
	addAuditEntry,
	createAgentDef,
	deleteAgentDef,
	getAgentDef,
	listAgentDefs,
	updateAgentDef,
} from "../../store/repo.js";

const AGENT_INPUT = z
	.object({
		name: z.string().min(1).max(80),
		description: z.string().max(500).optional(),
		system_prompt: z.string().min(1).max(16384),
		write_enabled: z.boolean().optional(),
		max_rounds: z.number().int().min(1).max(50).optional(),
		output_budget_bytes: z.number().int().min(1024).max(131072).optional(),
	})
	.strict();

const AGENT_PATCH = AGENT_INPUT.partial();

/**
 * @param {import("../../store/repo.js").AgentDefRow} agent
 */
function serializeAgent(agent) {
	return {
		...agent,
		write_enabled: agent.write_enabled === 1,
	};
}

/**
 * @param {import("fastify").FastifyInstance} app
 * @param {import("./index.js").RouteDeps} deps
 */
export function registerAgentRoutes(app, deps) {
	const { opts } = deps;

	app.get("/v1/agents", async () => ({
		agents: listAgentDefs(opts.db).map(serializeAgent),
	}));

	app.get("/v1/agents/:id", async (request, reply) => {
		const id = Number(/** @type {any} */ (request.params).id);
		if (!Number.isInteger(id) || id <= 0) {
			return reply.code(400).send({ error: "invalid-id" });
		}
		const agent = getAgentDef(opts.db, id);
		if (agent === undefined)
			return reply.code(404).send({ error: "not-found" });
		return { agent: serializeAgent(agent) };
	});

	app.post("/v1/agents", async (request, reply) => {
		const parsed = AGENT_INPUT.safeParse(request.body ?? {});
		if (!parsed.success) {
			return reply
				.code(400)
				.send({ error: "invalid-request", message: parsed.error.message });
		}
		try {
			const agent = createAgentDef(opts.db, {
				name: parsed.data.name,
				description: parsed.data.description,
				systemPrompt: parsed.data.system_prompt,
				writeEnabled: parsed.data.write_enabled,
				maxRounds: parsed.data.max_rounds,
				outputBudgetBytes: parsed.data.output_budget_bytes,
			});
			addAuditEntry(opts.db, {
				actor: "user",
				action: "agent-def-created",
				params: JSON.stringify({ agent_id: agent.id, name: agent.name }),
				resultSummary: agent.write_enabled === 1 ? "write" : "read-only",
			});
			return reply.code(201).send({ agent: serializeAgent(agent) });
		} catch (error) {
			if (
				/** @type {{ code?: string }} */ (error).code ===
				"SQLITE_CONSTRAINT_UNIQUE"
			) {
				return reply.code(409).send({ error: "agent-name-exists" });
			}
			throw error;
		}
	});

	app.put("/v1/agents/:id", async (request, reply) => {
		const id = Number(/** @type {any} */ (request.params).id);
		if (!Number.isInteger(id) || id <= 0) {
			return reply.code(400).send({ error: "invalid-id" });
		}
		const parsed = AGENT_PATCH.safeParse(request.body ?? {});
		if (!parsed.success) {
			return reply
				.code(400)
				.send({ error: "invalid-request", message: parsed.error.message });
		}
		try {
			const agent = updateAgentDef(opts.db, id, {
				name: parsed.data.name,
				description: parsed.data.description,
				systemPrompt: parsed.data.system_prompt,
				writeEnabled: parsed.data.write_enabled,
				maxRounds: parsed.data.max_rounds,
				outputBudgetBytes: parsed.data.output_budget_bytes,
			});
			if (agent === undefined) {
				return reply.code(404).send({ error: "not-found" });
			}
			addAuditEntry(opts.db, {
				actor: "user",
				action: "agent-def-updated",
				params: JSON.stringify({ agent_id: agent.id, name: agent.name }),
				resultSummary: agent.write_enabled === 1 ? "write" : "read-only",
			});
			return { agent: serializeAgent(agent) };
		} catch (error) {
			if (
				/** @type {{ code?: string }} */ (error).code ===
				"SQLITE_CONSTRAINT_UNIQUE"
			) {
				return reply.code(409).send({ error: "agent-name-exists" });
			}
			throw error;
		}
	});

	app.delete("/v1/agents/:id", async (request, reply) => {
		const id = Number(/** @type {any} */ (request.params).id);
		if (!Number.isInteger(id) || id <= 0) {
			return reply.code(400).send({ error: "invalid-id" });
		}
		const ok = deleteAgentDef(opts.db, id);
		if (ok) {
			addAuditEntry(opts.db, {
				actor: "user",
				action: "agent-def-deleted",
				params: JSON.stringify({ agent_id: id }),
				resultSummary: "deleted; sessions fall back to default prompt",
			});
		}
		return ok ? { ok: true } : reply.code(404).send({ error: "not-found" });
	});
}
