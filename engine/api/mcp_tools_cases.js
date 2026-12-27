// Guarded Case Files MCP tools. create/attach/export never send traffic;
// record_retest is the only network path and uses the shared sender.
import { z } from "zod";
import {
	CASE_SEVERITIES,
	EVIDENCE_KINDS,
	EVIDENCE_ROLES,
} from "../cases/repo.js";
import { exportCaseMarkdown } from "../cases/report.js";
import {
	attachCaseEvidence,
	createCase,
	getCase,
	recordCaseRetest,
} from "../cases/service.js";
import { redactText, redactValue } from "../tools/redact.js";
import { errorResult, jsonResult } from "./mcp_result.js";

/**
 * Stage 1.2: case bundles are egress — the linked evidence rows carry flow
 * targets (query tokens are secret shapes) and operator notes. Deep-redact
 * every string; shapes and numbers pass through untouched.
 * @param {unknown} value
 */
function caseEgress(value) {
	return jsonResult(redactValue(value));
}

/** @param {import("@modelcontextprotocol/sdk/server/mcp.js").McpServer} server @param {{ db: import("better-sqlite3").Database, blobStore: import("../store/blobs.js").BlobStore | null, hooks?: import("../pipeline/hooks.js").HookRegistry }} ctx */
export function registerCaseTools(server, { db, blobStore, hooks }) {
	server.registerTool(
		"create_case",
		{
			title: "Create investigation case",
			description:
				"Create a durable investigation and optionally link a baseline flow. Nothing is sent.",
			inputSchema: {
				title: z.string().trim().min(1).max(256),
				summary: z.string().max(65536).optional(),
				severity: z.enum(CASE_SEVERITIES).optional(),
				notes: z.string().max(65536).optional(),
				remediation: z.string().max(65536).optional(),
				baseline_flow_id: z.number().int().positive().optional(),
			},
		},
		async ({
			title,
			summary,
			severity,
			notes,
			remediation,
			baseline_flow_id,
		}) => {
			try {
				return caseEgress(
					createCase(db, {
						title,
						summary,
						severity,
						notes,
						remediation,
						...(baseline_flow_id !== undefined
							? { baselineFlowId: baseline_flow_id }
							: {}),
						actor: "agent",
					}),
				);
			} catch (err) {
				return errorResult(err instanceof Error ? err.message : String(err));
			}
		},
	);

	server.registerTool(
		"attach_evidence",
		{
			title: "Attach case evidence",
			description:
				"Link a flow, OAST callback, DOM sink, passive finding, parked Repeater POC, or extension run as baseline, proof, or retest.",
			inputSchema: {
				case_id: z.number().int().positive(),
				kind: z.enum(EVIDENCE_KINDS),
				evidence_id: z.number().int().positive(),
				role: z.enum(EVIDENCE_ROLES),
				note: z.string().max(4096).optional(),
			},
		},
		async ({ case_id, kind, evidence_id, role, note }) => {
			try {
				return caseEgress(
					attachCaseEvidence(db, {
						caseId: case_id,
						kind,
						evidenceId: evidence_id,
						role,
						note,
						actor: "agent",
					}),
				);
			} catch (err) {
				return errorResult(err instanceof Error ? err.message : String(err));
			}
		},
	);

	server.registerTool(
		"get_case",
		{
			title: "Get investigation case",
			description:
				"Read case metadata, evidence timeline, and flow relations without raw bodies or credential headers.",
			inputSchema: { case_id: z.number().int().positive() },
		},
		async ({ case_id }) => {
			const bundle = getCase(db, case_id);
			return bundle === undefined
				? errorResult("case not found")
				: caseEgress(bundle);
		},
	);

	server.registerTool(
		"record_retest",
		{
			title: "Record explicit retest",
			description:
				"Send caller-supplied raw bytes through the shared scope/budget/audit path, attach the new flow(s) as retest evidence, and route the reported outcome through the verdict service. A reported verdict is an operator-labelled override (never rule-derived); with repetitions > 1 a flaky reproduction refuses a claimed confirmation and records inconclusive instead.",
			inputSchema: {
				case_id: z.number().int().positive(),
				baseline_flow_id: z.number().int().positive(),
				raw_b64: z
					.string()
					.min(1)
					.max(4 * 1024 * 1024),
				scheme: z.enum(["http", "https"]).optional(),
				port: z.number().int().min(1).max(65535).optional(),
				verdict: z.enum(["fixed", "vulnerable", "inconclusive"]).optional(),
				repetitions: z.number().int().min(1).max(10).optional(),
			},
		},
		async ({
			case_id,
			baseline_flow_id,
			raw_b64,
			scheme,
			port,
			verdict,
			repetitions,
		}) => {
			try {
				const result = await recordCaseRetest(db, blobStore, {
					caseId: case_id,
					baselineFlowId: baseline_flow_id,
					raw: Buffer.from(raw_b64, "base64"),
					scheme,
					port,
					verdict,
					repetitions,
					source: "agent",
					actor: "agent",
					...(hooks === undefined ? {} : { hooks }),
				});
				// Stage 1.2: res_b64 is egress — redact lossless-text slices
				// (a binary response passes through byte-exact, like
				// get_flow_body's fidelity mode). The REST retest path stays
				// raw: trusted-local.
				const resRaw = Buffer.from(result.res_b64, "base64");
				const asText = resRaw.toString("utf8");
				const data = Buffer.from(asText, "utf8").equals(resRaw)
					? Buffer.from(redactText(asText).text, "utf8").toString("base64")
					: result.res_b64;
				return jsonResult({
					...result,
					case: redactValue(result.case),
					res_b64: data,
				});
			} catch (err) {
				return errorResult(err instanceof Error ? err.message : String(err));
			}
		},
	);

	server.registerTool(
		"export_case",
		{
			title: "Export case Markdown",
			description:
				"Export deterministic Markdown with metadata, hashes, evidence roles, lineage, retest comparison, and redaction-safe fields.",
			inputSchema: { case_id: z.number().int().positive() },
		},
		async ({ case_id }) => {
			const bundle = getCase(db, case_id);
			if (bundle === undefined) return errorResult("case not found");
			return jsonResult({
				case_id,
				markdown: exportCaseMarkdown(db, blobStore, bundle),
			});
		},
	);
}
