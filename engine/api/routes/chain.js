// Stage 4.4/4.6 — the operator chain surface: approval, denial, step
// resolution and inspection. Approval and resolution are OPERATOR actions
// (channel recorded) — no MCP tool can approve, deny or resolve (I-32);
// the agent-facing tools (plan_chain/run_chain/…) live in
// engine/api/mcp_tools_chain.js and call the same service.
import { z } from "zod";
import { runChain } from "../../chain/execute.js";
import {
	approveChain,
	cancelChain,
	denyChain,
	getChain,
	planChain,
	resolveStep,
	verifyChain,
} from "../../chain/service.js";
import { listRuns, listRunsForCase } from "../../chain/store.js";

const PLAN_INPUT = z
	.object({
		contract: z.record(z.string(), z.unknown()),
		plan: z.unknown(),
	})
	.strict();

const APPROVE_INPUT = z
	.object({
		contract_hash: z.string().length(64),
		plan_hash: z.string().length(64),
		approver_ref: z.string().min(1).max(256),
		// Stage 5: the operator surface records which channel approved — the
		// UI (default) or the `bc chain` CLI. No MCP tool reaches this route.
		channel: z.enum(["ui", "cli"]).default("ui"),
	})
	.strict();

const RESOLVE_INPUT = z
	.object({
		resolution: z.enum(["succeeded", "failed", "abort"]),
		reason: z.string().min(1).max(4096),
	})
	.strict();

/**
 * @param {import("fastify").FastifyInstance} app
 * @param {import("./index.js").RouteDeps} deps
 */
export function registerChainRoutes(app, deps) {
	const { opts, hooks } = deps;

	// Stage 5 — the operator queue: every run with step counts, newest first.
	// `?status=pending-approval` is the fallback-approval queue.
	app.get("/v1/chains", async (request) => {
		const query = /** @type {Record<string, string>} */ (request.query);
		return {
			runs: listRuns(opts.db, {
				...(typeof query.status === "string" ? { status: query.status } : {}),
				...(query.limit === undefined ? {} : { limit: Number(query.limit) }),
			}),
		};
	});

	// Stage 5 — chain steps in one case's timeline: the runs whose recorded
	// flows carry the case's evidence.
	app.get("/v1/cases/:id/chains", async (request) => {
		const id = Number(/** @type {any} */ (request.params).id);
		const runIds = listRunsForCase(opts.db, id);
		return { runs: runIds.map((runId) => getChain(opts.db, runId)) };
	});

	app.post("/v1/chains", async (request, reply) => {
		const parsed = PLAN_INPUT.safeParse(request.body);
		if (!parsed.success)
			return reply
				.code(400)
				.send({ error: "invalid-plan", message: parsed.error.message });
		try {
			const planned = planChain(opts.db, {
				contract: parsed.data.contract,
				plan: parsed.data.plan,
				actor: "user",
			});
			return reply.code(201).send(planned);
		} catch (err) {
			return reply.code(400).send({
				error: "plan-refused",
				message: err instanceof Error ? err.message : String(err),
			});
		}
	});

	app.post("/v1/chains/:id/run", async (request, reply) => {
		const id = Number(/** @type {any} */ (request.params).id);
		try {
			return await runChain(opts.db, opts.blobStore ?? null, {
				runId: id,
				hooks,
			});
		} catch (err) {
			return reply.code(400).send({
				error: "run-refused",
				message: err instanceof Error ? err.message : String(err),
			});
		}
	});

	app.get("/v1/chains/:id", async (request, reply) => {
		const id = Number(/** @type {any} */ (request.params).id);
		const chain = getChain(opts.db, id);
		if (chain === undefined)
			return reply.code(404).send({ error: "chain-not-found" });
		return chain;
	});

	app.post("/v1/chains/:id/approve", async (request, reply) => {
		const id = Number(/** @type {any} */ (request.params).id);
		const parsed = APPROVE_INPUT.safeParse(request.body);
		if (!parsed.success)
			return reply
				.code(400)
				.send({ error: "invalid-approval", message: parsed.error.message });
		try {
			const run = approveChain(opts.db, {
				runId: id,
				channel: parsed.data.channel,
				approverRef: parsed.data.approver_ref,
				expectedContractHash: parsed.data.contract_hash,
				expectedPlanHash: parsed.data.plan_hash,
				actor: "user",
			});
			return { status: run?.status, approved_ms: run?.approved_ms };
		} catch (err) {
			return reply.code(400).send({
				error: "approval-refused",
				message: err instanceof Error ? err.message : String(err),
			});
		}
	});

	app.post("/v1/chains/:id/deny", async (request, reply) => {
		const id = Number(/** @type {any} */ (request.params).id);
		try {
			const run = denyChain(opts.db, { runId: id, actor: "user" });
			return { status: run?.status };
		} catch (err) {
			return reply.code(400).send({
				error: "deny-refused",
				message: err instanceof Error ? err.message : String(err),
			});
		}
	});

	app.post("/v1/chains/:id/cancel", async (request, reply) => {
		const id = Number(/** @type {any} */ (request.params).id);
		try {
			const run = cancelChain(opts.db, { runId: id, actor: "user" });
			return { status: run?.status };
		} catch (err) {
			return reply.code(400).send({
				error: "cancel-refused",
				message: err instanceof Error ? err.message : String(err),
			});
		}
	});

	app.post("/v1/chains/:id/steps/:stepId/resolve", async (request, reply) => {
		const id = Number(/** @type {any} */ (request.params).id);
		const stepId = String(/** @type {any} */ (request.params).stepId);
		const parsed = RESOLVE_INPUT.safeParse(request.body);
		if (!parsed.success)
			return reply
				.code(400)
				.send({ error: "invalid-resolution", message: parsed.error.message });
		try {
			const run = resolveStep(opts.db, {
				runId: id,
				stepId,
				resolution: parsed.data.resolution,
				reason: parsed.data.reason,
				actor: "user",
			});
			return { status: run?.status };
		} catch (err) {
			return reply.code(400).send({
				error: "resolution-refused",
				message: err instanceof Error ? err.message : String(err),
			});
		}
	});

	app.get("/v1/chains/:id/verify", async (request, reply) => {
		const id = Number(/** @type {any} */ (request.params).id);
		try {
			return verifyChain(opts.db, id);
		} catch (err) {
			return reply.code(404).send({
				error: "chain-not-found",
				message: err instanceof Error ? err.message : String(err),
			});
		}
	});
}
