// Engine API routes: scanner. Split out of rest.js so no file crosses the
// 400-line rule. Registered by createApiApp with the shared deps object.
import { z } from "zod";
import { countScanFindings } from "../../store/repo.js";
import { ScannerError } from "../../tools/scanner/manager.js";
import {
	SCANNER_FINDINGS_QUERY,
	SCANNER_PLAN_INPUT,
	SCANNER_START_INPUT,
} from "../rest_schemas.js";
import {
	sendFailure,
	serializePlan,
	serializeScan,
} from "../rest_serialize.js";

/**
 * @param {import("fastify").FastifyInstance} app
 * @param {import("./index.js").RouteDeps} deps
 */
export function registerScannerRoutes(app, deps) {
	const { opts, scanner } = deps;

	// --- backlog: the active scanner ----------------------------------
	//
	// The two-step shape is the safety model, not an API quirk: plan first
	// (nothing is sent, the caller gets the request count and the hash),
	// then start with `confirm_hash` — the engine refuses a start whose
	// plan no longer hashes to what the user approved (ADR-7).
	/** @param {import("../../tools/scanner/manager.js").ScannerError} err */
	const scannerFailure = (err) =>
		err.code === "out-of-scope"
			? 403
			: err.code === "confirmation-required"
				? 409
				: 422;

	app.post("/v1/scanner/plan", async (request, reply) => {
		const parsed = SCANNER_PLAN_INPUT.safeParse(request.body);
		if (!parsed.success) {
			return reply
				.code(400)
				.send({ error: "invalid-request", message: parsed.error.message });
		}
		try {
			const { plan } = scanner.planScan({
				flowId: parsed.data.flow_id,
				checks: parsed.data.checks,
				points: parsed.data.points,
			});
			return { plan: serializePlan(plan) };
		} catch (err) {
			if (err instanceof ScannerError) {
				return reply
					.code(scannerFailure(err))
					.send({ error: err.code, message: err.message });
			}
			return sendFailure(reply, err);
		}
	});

	app.post("/v1/scanner/scans", async (request, reply) => {
		const parsed = SCANNER_START_INPUT.safeParse(request.body);
		if (!parsed.success) {
			return reply
				.code(400)
				.send({ error: "invalid-request", message: parsed.error.message });
		}
		try {
			const scanId = scanner.start({
				flowId: parsed.data.flow_id,
				checks: parsed.data.checks,
				points: parsed.data.points,
				maxRequests: parsed.data.max_requests,
				confirmHash: parsed.data.confirm_hash,
				config: parsed.data.config,
			});
			const job = scanner.getJob(scanId);
			return reply
				.code(201)
				.send({ scan: job === undefined ? null : serializeScan(job) });
		} catch (err) {
			if (err instanceof ScannerError) {
				const plan =
					"plan" in err
						? serializePlan(
								/** @type {import("../../tools/scanner/plan.js").ScanPlan} */ (
									err.plan
								),
							)
						: undefined;
				return reply.code(scannerFailure(err)).send({
					error: err.code,
					message: err.message,
					...(plan === undefined ? {} : { plan }),
				});
			}
			return sendFailure(reply, err);
		}
	});

	app.get("/v1/scanner/scans", async (request) => {
		const parsed = z
			.object({
				limit: z.coerce.number().int().min(1).max(500).default(50),
				offset: z.coerce.number().int().min(0).default(0),
			})
			.safeParse(request.query);
		const { limit, offset } = parsed.success
			? parsed.data
			: { limit: 50, offset: 0 };
		return { scans: scanner.listJobs({ limit, offset }).map(serializeScan) };
	});

	app.get("/v1/scanner/scans/:id", async (request, reply) => {
		const id = Number(/** @type {any} */ (request.params).id);
		if (!Number.isInteger(id) || id <= 0) {
			return reply.code(400).send({ error: "invalid-id" });
		}
		const job = scanner.getJob(id);
		if (job === undefined) {
			return reply.code(404).send({ error: "not-found" });
		}
		return { scan: serializeScan(job) };
	});

	app.get("/v1/scanner/scans/:id/findings", async (request, reply) => {
		const id = Number(/** @type {any} */ (request.params).id);
		const parsed = SCANNER_FINDINGS_QUERY.safeParse(request.query);
		if (!Number.isInteger(id) || id <= 0 || !parsed.success) {
			return reply.code(400).send({ error: "invalid-request" });
		}
		return {
			findings: scanner.listFindings(id, {
				limit: parsed.data.limit,
				offset: parsed.data.offset,
				severity: parsed.data.severity,
			}),
			total: countScanFindings(opts.db, id, {
				...(parsed.data.severity === undefined
					? {}
					: { severity: parsed.data.severity }),
			}),
		};
	});

	app.post("/v1/scanner/scans/:id/cancel", async (request, reply) => {
		const id = Number(/** @type {any} */ (request.params).id);
		if (!Number.isInteger(id) || id <= 0) {
			return reply.code(400).send({ error: "invalid-id" });
		}
		const ok = scanner.cancel(id);
		if (!ok) return reply.code(404).send({ error: "not-running" });
		const job = scanner.getJob(id);
		return { scan: job === undefined ? null : serializeScan(job) };
	});
}
