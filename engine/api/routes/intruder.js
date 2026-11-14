// Engine API routes: intruder. Split out of rest.js so no file crosses the
// 400-line rule. Registered by createApiApp with the shared deps object.
import { z } from "zod";
import { IntruderError } from "../../tools/intruder/index.js";
import { INTRUDER_JOB, INTRUDER_RESULTS_QUERY } from "../rest_schemas.js";
import { sendFailure } from "../rest_serialize.js";

/**
 * @param {import("fastify").FastifyInstance} app
 * @param {import("./index.js").RouteDeps} deps
 */
export function registerIntruderRoutes(app, deps) {
	const { intruder, macros } = deps;

	app.post("/v1/intruder/jobs", async (request, reply) => {
		const parsed = INTRUDER_JOB.safeParse(request.body);
		if (!parsed.success) {
			return reply
				.code(400)
				.send({ error: "invalid-request", message: parsed.error.message });
		}
		/** @type {Buffer} */
		let raw = Buffer.from(parsed.data.raw_b64, "base64");
		const macroIds = parsed.data.macro_ids ?? [];
		if (macroIds.length > 0) {
			try {
				const resolved = await macros.resolve({ raw, macroIds });
				if (resolved.missing.length > 0) {
					return reply
						.code(422)
						.send({ error: "missing-tokens", missing: resolved.missing });
				}
				raw = resolved.raw;
			} catch (err) {
				return sendFailure(reply, err);
			}
		}
		try {
			const jobId = intruder.start({
				raw,
				mode: parsed.data.mode,
				payload_sets: parsed.data.payload_sets,
				processors: parsed.data.processors ?? {},
				config: parsed.data.config ?? {},
				match_pattern: parsed.data.match_pattern ?? "",
			});
			const job = intruder.getJob(jobId);
			return reply.code(201).send({ job });
		} catch (err) {
			if (err instanceof IntruderError) {
				const code = err.code === "out-of-scope" ? 403 : 422;
				return reply.code(code).send({ error: err.code, message: err.message });
			}
			return reply.code(422).send({
				error: "job-failed",
				message: err instanceof Error ? err.message : String(err),
			});
		}
	});

	app.get("/v1/intruder/jobs", async (request) => {
		const parsed = z
			.object({
				limit: z.coerce.number().int().min(1).max(1000).default(50),
				offset: z.coerce.number().int().min(0).default(0),
			})
			.safeParse(request.query);
		const { limit, offset } = parsed.success
			? parsed.data
			: { limit: 50, offset: 0 };
		return { jobs: intruder.listJobs({ limit, offset }) };
	});

	app.get("/v1/intruder/jobs/:id", async (request, reply) => {
		const id = Number(/** @type {any} */ (request.params).id);
		if (!Number.isInteger(id) || id <= 0) {
			return reply.code(400).send({ error: "invalid-id" });
		}
		const job = intruder.getJob(id);
		if (job === undefined) {
			return reply.code(404).send({ error: "not-found" });
		}
		return { job };
	});

	app.get("/v1/intruder/jobs/:id/results", async (request, reply) => {
		const id = Number(/** @type {any} */ (request.params).id);
		const parsed = INTRUDER_RESULTS_QUERY.safeParse(request.query);
		if (!Number.isInteger(id) || id <= 0 || !parsed.success) {
			return reply.code(400).send({ error: "invalid-request" });
		}
		return {
			results: intruder.listResults(id, {
				limit: parsed.data.limit,
				offset: parsed.data.offset,
				sort: parsed.data.sort,
				order: parsed.data.order,
				matchedOnly: parsed.data.matched_only,
			}),
		};
	});

	app.post("/v1/intruder/jobs/:id/pause", async (request, reply) => {
		const id = Number(/** @type {any} */ (request.params).id);
		if (!Number.isInteger(id) || id <= 0) {
			return reply.code(400).send({ error: "invalid-id" });
		}
		const ok = intruder.pause(id);
		if (!ok) return reply.code(404).send({ error: "not-running" });
		return { job: intruder.getJob(id) };
	});

	app.post("/v1/intruder/jobs/:id/resume", async (request, reply) => {
		const id = Number(/** @type {any} */ (request.params).id);
		if (!Number.isInteger(id) || id <= 0) {
			return reply.code(400).send({ error: "invalid-id" });
		}
		const ok = intruder.resume(id);
		if (!ok) return reply.code(404).send({ error: "not-running" });
		return { job: intruder.getJob(id) };
	});

	app.post("/v1/intruder/jobs/:id/cancel", async (request, reply) => {
		const id = Number(/** @type {any} */ (request.params).id);
		if (!Number.isInteger(id) || id <= 0) {
			return reply.code(400).send({ error: "invalid-id" });
		}
		const ok = intruder.cancel(id);
		if (!ok) return reply.code(404).send({ error: "not-running" });
		return { job: intruder.getJob(id) };
	});
}
