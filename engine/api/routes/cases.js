// Case Files REST surface. The same service powers MCP tools; raw evidence is
// only read for hashes/comparisons, never replayed without an explicit retest.

import {
	evaluateFixedRule,
	evaluateVerdictRule,
} from "../../cases/evaluate.js";
import { createPocTemplate, listPocTemplates } from "../../cases/poc_v1.js";
import { listInvestigations } from "../../cases/repo.js";
import { exportCaseMarkdown } from "../../cases/report.js";
import { planRetest } from "../../cases/retest_pack.js";
import {
	attachCaseEvidence,
	createCase,
	getCase,
	materializePocToRepeater,
	recordCaseRetest,
	updateCase,
} from "../../cases/service.js";
import {
	getCaseVerdict,
	listCaseVerdicts,
	setOperatorVerdict,
} from "../../cases/verdict.js";
import { renderHtmlReport } from "../../report/html_report.js";
import {
	CASE_CREATE,
	CASE_LIST_QUERY,
	CASE_PATCH,
	EVALUATE_INPUT,
	EVIDENCE_INPUT,
	POC_CREATE_INPUT,
	RETEST_INPUT,
	RETEST_PACK_INPUT,
	VERDICT_INPUT,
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
				repetitions: parsed.data.repetitions,
				source: "repeater",
				actor: "user",
				hooks,
			});
		} catch (err) {
			return sendFailure(reply, err);
		}
	});

	// Stage 6 — the retest pack: compile a replay recipe from a POC v1
	// template into a pending-approval chain run (own retest contract, no
	// pre-contract send). Approval + execution flow through /v1/chains.
	app.post("/v1/cases/:id/retest-pack", async (request, reply) => {
		const caseId = Number(/** @type {any} */ (request.params).id);
		const parsed = RETEST_PACK_INPUT.safeParse(request.body);
		if (!parsed.success)
			return reply
				.code(400)
				.send({ error: "invalid-retest-pack", message: parsed.error.message });
		try {
			const planned = planRetest(opts.db, caseId, parsed.data.poc_id, {
				repetitions: parsed.data.repetitions,
				mode: parsed.data.mode,
				...(parsed.data.positive_control_flow_id === undefined
					? {}
					: {
							positiveControlFlowId: parsed.data.positive_control_flow_id,
						}),
				actor: "user",
			});
			return reply.code(201).send(planned);
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			const code =
				message === "case not found" || message === "poc-template-not-found"
					? 404
					: 400;
			return reply.code(code).send({ error: "retest-plan-refused", message });
		}
	});

	app.get("/v1/cases/:id/verdicts", async (request, reply) => {
		const id = Number(/** @type {any} */ (request.params).id);
		if (getCaseVerdict(opts.db, id) === undefined)
			return reply.code(404).send({ error: "case-not-found" });
		return {
			verdict: getCaseVerdict(opts.db, id),
			history: listCaseVerdicts(opts.db, id),
		};
	});

	app.post("/v1/cases/:id/verdict", async (request, reply) => {
		const id = Number(/** @type {any} */ (request.params).id);
		const parsed = VERDICT_INPUT.safeParse(request.body);
		if (!parsed.success)
			return reply
				.code(400)
				.send({ error: "invalid-verdict", message: parsed.error.message });
		try {
			setOperatorVerdict(opts.db, {
				caseId: id,
				verdict: /** @type {string} */ (parsed.data.verdict),
				reason: parsed.data.reason ?? "",
				actor: "user",
			});
			return { verdict: getCaseVerdict(opts.db, id) };
		} catch (err) {
			return reply.code(400).send({
				error: "verdict-refused",
				message: err instanceof Error ? err.message : String(err),
			});
		}
	});

	app.post("/v1/cases/:id/evaluate", async (request, reply) => {
		const id = Number(/** @type {any} */ (request.params).id);
		const parsed = EVALUATE_INPUT.safeParse(request.body);
		if (!parsed.success)
			return reply
				.code(400)
				.send({ error: "invalid-evaluate", message: parsed.error.message });
		try {
			const evaluate =
				parsed.data.mode === "fixed" ? evaluateFixedRule : evaluateVerdictRule;
			const verdict = evaluate(opts.db, opts.blobStore ?? null, {
				caseId: id,
				ruleId: parsed.data.rule_id,
				inputs: parsed.data.inputs,
				actor: "user",
			});
			return { verdict };
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			const code = message.startsWith("unknown-rule") ? 404 : 400;
			return reply.code(code).send({ error: "evaluate-refused", message });
		}
	});

	app.post("/v1/cases/:id/pocs", async (request, reply) => {
		const id = Number(/** @type {any} */ (request.params).id);
		const parsed = POC_CREATE_INPUT.safeParse(request.body);
		if (!parsed.success)
			return reply
				.code(400)
				.send({ error: "invalid-poc", message: parsed.error.message });
		try {
			const poc = createPocTemplate(opts.db, {
				investigationId: id,
				name: parsed.data.name,
				template: parsed.data.template,
				expectation: parsed.data.expectation,
				expiresMs: parsed.data.expires_ms ?? null,
			});
			return reply.code(201).send(poc);
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			const code = message === "case not found" ? 404 : 400;
			return reply.code(code).send({ error: "poc-create-failed", message });
		}
	});

	app.get("/v1/cases/:id/pocs", async (request) => {
		const id = Number(/** @type {any} */ (request.params).id);
		return { pocs: listPocTemplates(opts.db, id) };
	});

	app.post("/v1/pocs/:id/to-repeater", async (request, reply) => {
		const pocId = Number(/** @type {any} */ (request.params).id);
		try {
			return materializePocToRepeater(opts.db, opts.blobStore ?? null, pocId, {
				actor: "user",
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

	// Stage 7 — the self-contained HTML report (no scripts, strict CSP,
	// deterministic bytes). Class-3 redacted evidence: safe to hand out.
	app.get("/v1/report.html", async (_request, reply) => {
		const ids = /** @type {Array<{ id: number }>} */ (
			opts.db.prepare("SELECT id FROM investigation ORDER BY id").all()
		);
		const bundles = ids
			.map((row) => getCase(opts.db, row.id))
			.filter((bundle) => bundle !== undefined);
		return reply
			.header("content-type", "text/html; charset=utf-8")
			.header("content-disposition", 'attachment; filename="report.html"')
			.send(renderHtmlReport(opts.db, opts.blobStore ?? null, bundles));
	});
}
