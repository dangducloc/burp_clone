// Case Files REST surface. The same service powers MCP tools; raw evidence is
// only read for hashes/comparisons, never replayed without an explicit retest.

import { listInvestigations } from "../../cases/repo.js";
import { exportCaseMarkdown } from "../../cases/report.js";
import {
	attachCaseEvidence,
	createCase,
	getCase,
	recordCaseRetest,
	updateCase,
} from "../../cases/service.js";
import {
	CASE_CREATE,
	CASE_LIST_QUERY,
	CASE_PATCH,
	EVIDENCE_INPUT,
	RETEST_INPUT,
} from "../case_schemas.js";
import { sendFailure } from "../rest_serialize.js";

/** @param {import("fastify").FastifyInstance} app @param {import("./index.js").RouteDeps} deps */
export function registerCaseRoutes(app, deps) {
	const { opts, hooks } = deps;

	app.get("/v1/cases", async (request, reply) => {
		const parsed = CASE_LIST_QUERY.safeParse(request.query);
		if (!parsed.success)
			return reply.code(400).send({ error: "invalid-query" });
		return { cases: listInvestigations(opts.db, parsed.data.limit) };
	});

	app.post("/v1/cases", async (request, reply) => {
		const parsed = CASE_CREATE.safeParse(request.body);
		if (!parsed.success)
			return reply
				.code(400)
				.send({ error: "invalid-case", message: parsed.error.message });
		try {
			const bundle = createCase(opts.db, {
				title: parsed.data.title,
				summary: parsed.data.summary,
				severity: parsed.data.severity,
				notes: parsed.data.notes,
				remediation: parsed.data.remediation,
				...(parsed.data.baseline_flow_id !== undefined
					? { baselineFlowId: parsed.data.baseline_flow_id }
					: {}),
				actor: "user",
			});
			return reply.code(201).send(bundle);
		} catch (err) {
			return reply.code(400).send({
				error: "case-create-failed",
				message: err instanceof Error ? err.message : String(err),
			});
		}
	});

	app.get("/v1/cases/:id", async (request, reply) => {
		const id = Number(/** @type {any} */ (request.params).id);
		const bundle = getCase(opts.db, id);
		if (bundle === undefined)
			return reply.code(404).send({ error: "case-not-found" });
		return bundle;
	});

	app.patch("/v1/cases/:id", async (request, reply) => {
		const id = Number(/** @type {any} */ (request.params).id);
		const parsed = CASE_PATCH.safeParse(request.body);
		if (!parsed.success)
			return reply
				.code(400)
				.send({ error: "invalid-case", message: parsed.error.message });
		try {
			updateCase(opts.db, id, { ...parsed.data, actor: "user" });
			return getCase(opts.db, id);
		} catch (err) {
			return reply.code(400).send({
				error: "case-update-failed",
				message: err instanceof Error ? err.message : String(err),
			});
		}
	});

	app.post("/v1/cases/:id/evidence", async (request, reply) => {
		const caseId = Number(/** @type {any} */ (request.params).id);
		const parsed = EVIDENCE_INPUT.safeParse(request.body);
		if (!parsed.success)
			return reply
				.code(400)
				.send({ error: "invalid-evidence", message: parsed.error.message });
		try {
			return attachCaseEvidence(opts.db, {
				caseId,
				kind: parsed.data.kind,
				evidenceId: parsed.data.evidence_id,
				role: parsed.data.role,
				note: parsed.data.note,
				actor: "user",
			});
		} catch (err) {
			return reply.code(400).send({
				error: "evidence-attach-failed",
				message: err instanceof Error ? err.message : String(err),
			});
		}
	});

	app.post("/v1/cases/:id/retest", async (request, reply) => {
		const caseId = Number(/** @type {any} */ (request.params).id);
		const parsed = RETEST_INPUT.safeParse(request.body);
		if (!parsed.success)
			return reply
				.code(400)
				.send({ error: "invalid-retest", message: parsed.error.message });
		try {
			return await recordCaseRetest(opts.db, opts.blobStore ?? null, {
				caseId,
				baselineFlowId: parsed.data.baseline_flow_id,
				raw: Buffer.from(parsed.data.raw_b64, "base64"),
				scheme: parsed.data.scheme,
				port: parsed.data.port,
				verdict: parsed.data.verdict,
				source: "repeater",
				actor: "user",
				hooks,
			});
		} catch (err) {
			return sendFailure(reply, err);
		}
	});

	app.get("/v1/cases/:id/export", async (request, reply) => {
		const id = Number(/** @type {any} */ (request.params).id);
		const bundle = getCase(opts.db, id);
		if (bundle === undefined)
			return reply.code(404).send({ error: "case-not-found" });
		return reply
			.header("content-type", "text/markdown; charset=utf-8")
			.header("content-disposition", `attachment; filename="case-${id}.md"`)
			.send(exportCaseMarkdown(opts.db, opts.blobStore ?? null, bundle));
	});
}
