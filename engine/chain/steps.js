// Stage 4.3 — non-send step execution: observe, derive, compare, attach and
// verdict. These never open a socket; they read recorded data, materialize
// bytes, link evidence or evaluate verdict rules. Each returns the terminal
// payload for the runner to commit.
import { flowMessage } from "../api/rest_serialize.js";
import { evaluateFixedRule, evaluateVerdictRule } from "../cases/evaluate.js";
import { materializePoc } from "../cases/poc_v1.js";
import { attachCaseEvidence } from "../cases/service.js";
import { getFlow, listOastInteractions } from "../store/repo.js";
import { compareMessages } from "../tools/comparer.js";
import { resolveSendRequest } from "../tools/probe/index.js";
import { getSteps } from "./store.js";

/**
 * @param {import("better-sqlite3").Database} db
 * @param {number} runId
 * @param {string} stepId
 */
export function stepFlowId(db, runId, stepId) {
	const steps = /** @type {Array<Record<string, any>>} */ (getSteps(db, runId));
	const step = steps.find((entry) => entry.step_id === stepId);
	const flowId = step?.flow_id;
	if (typeof flowId !== "number")
		throw new Error(`step "${stepId}" recorded no flow`);
	return flowId;
}

/**
 * @param {number} runId
 * @param {string} stepId
 * @param {string} action
 * @param {Record<string, unknown>} extra
 */
export function stepAudit(runId, stepId, action, extra) {
	return {
		actor: /** @type {"user" | "agent" | "system"} */ ("agent"),
		action,
		params: JSON.stringify({ run_id: runId, step_id: stepId, ...extra }),
		resultSummary: action,
	};
}

/**
 * @typedef {{ status: "complete" | "failed", resultJson: string | null, flowId: number | null, error: string | null, auditExtra: Record<string, unknown> }} StepOutcome
 */

/**
 * Executes one non-send step.
 * @param {import("better-sqlite3").Database} db
 * @param {import("../store/blobs.js").BlobStore | null} blobStore
 * @param {number} runId
 * @param {Record<string, any>} stepRow
 * @param {Record<string, any>} params
 * @returns {Promise<StepOutcome>}
 */
export async function executeNonSendStep(
	db,
	blobStore,
	runId,
	stepRow,
	params,
) {
	try {
		switch (stepRow.kind) {
			case "observe": {
				const flow = getFlow(db, Number(params.flow_id));
				return {
					status: "complete",
					resultJson: JSON.stringify({
						flow_id: flow?.id,
						status: flow?.status,
						state: flow?.state,
						target: flow?.target,
					}),
					flowId: null,
					error: null,
					auditExtra: { kind: "observe" },
				};
			}
			case "derive": {
				// Stage 6: a POC-template derive materializes fresh on every
				// execution — derived values (rotating tokens) re-extract from the
				// named control response each replay (I-27); role values resolve
				// sender-adjacent. The scheme/port live in the contract, not here.
				if (params.poc_id !== undefined) {
					const materialized = materializePoc(
						db,
						blobStore,
						Number(params.poc_id),
					);
					return {
						status: "complete",
						resultJson: JSON.stringify({
							request_b64: materialized.raw.toString("base64"),
							poc_id: Number(params.poc_id),
							role: materialized.role,
							template_hash: materialized.templateHash,
						}),
						flowId: null,
						error: null,
						auditExtra: { kind: "derive", poc_id: Number(params.poc_id) },
					};
				}
				const resolved = resolveSendRequest(
					{ db, blobStore },
					{
						mode: "flow_baseline",
						flow_id: Number(params.flow_id),
						mutation: params.mutation,
					},
				);
				if ("code" in resolved)
					throw new Error(`${resolved.code}: ${resolved.message}`);
				return {
					status: "complete",
					resultJson: JSON.stringify({
						request_b64: resolved.raw.toString("base64"),
						scheme: resolved.scheme,
						port: resolved.port,
					}),
					flowId: null,
					error: null,
					auditExtra: { kind: "derive" },
				};
			}
			case "compare": {
				const controlFlow = stepFlowId(db, runId, String(params.control_ref));
				const probeFlow = stepFlowId(db, runId, String(params.probe_ref));
				const before =
					flowMessage(db, blobStore, controlFlow, "res") ?? Buffer.alloc(0);
				const after =
					flowMessage(db, blobStore, probeFlow, "res") ?? Buffer.alloc(0);
				return {
					status: "complete",
					resultJson: JSON.stringify(compareMessages(before, after).summary),
					flowId: null,
					error: null,
					auditExtra: { kind: "compare" },
				};
			}
			case "attach": {
				const evidenceFlow = stepFlowId(db, runId, String(params.evidence_ref));
				attachCaseEvidence(db, {
					caseId: Number(params.case_id),
					kind: "flow",
					evidenceId: evidenceFlow,
					role: String(params.role ?? "proof"),
					actor: "agent",
				});
				return {
					status: "complete",
					resultJson: JSON.stringify({ evidence_flow_id: evidenceFlow }),
					flowId: evidenceFlow,
					error: null,
					auditExtra: { kind: "attach" },
				};
			}
			case "verdict": {
				const verdict = verdictStep(db, blobStore, runId, params);
				return {
					status: "complete",
					resultJson: JSON.stringify(verdict),
					flowId: null,
					error: null,
					auditExtra: { kind: "verdict", verdict: verdict.verdict },
				};
			}
			default:
				return {
					status: "failed",
					resultJson: null,
					flowId: null,
					error: `unknown step kind ${String(stepRow.kind)}`,
					auditExtra: { kind: "unknown" },
				};
		}
	} catch (error) {
		return {
			status: "failed",
			resultJson: null,
			flowId: null,
			error: error instanceof Error ? error.message : String(error),
			auditExtra: { error: "step failed" },
		};
	}
}

/**
 * The verdict step: referenced prior-step flows are attached to the case
 * (audited) so the rule's evidence-not-linked guard holds, then the
 * versioned rule evaluates with the same semantics as the REST surface.
 * @param {import("better-sqlite3").Database} db
 * @param {import("../store/blobs.js").BlobStore | null} blobStore
 * @param {number} runId
 * @param {Record<string, any>} params
 */
function verdictStep(db, blobStore, runId, params) {
	const caseId = Number(params.case_id);
	const refs = /** @type {Record<string, string[]>} */ (params.refs ?? {});
	/** @param {string} bucket */
	const flowIdsFor = (bucket) =>
		(refs[bucket] ?? []).map((stepId) => stepFlowId(db, runId, stepId));
	for (const bucket of Object.keys(refs)) {
		for (const flowId of flowIdsFor(bucket)) {
			try {
				attachCaseEvidence(db, {
					caseId,
					kind: "flow",
					evidenceId: flowId,
					role:
						bucket === "control" || bucket === "positive_control"
							? "baseline"
							: "proof",
					actor: "agent",
				});
			} catch {
				// already linked
			}
		}
	}
	// OOB/DOM rules: token ids and sink-event ids ride in params (recorded-data
	// references validated at plan time). Attach the non-flow evidence too so
	// the case timeline carries the mechanism, mirroring the flow attach above.
	if (Array.isArray(params.dom_sink_event_ids)) {
		for (const sinkId of params.dom_sink_event_ids) {
			try {
				attachCaseEvidence(db, {
					caseId,
					kind: "dom_sink_event",
					evidenceId: Number(sinkId),
					role: "proof",
					actor: "agent",
				});
			} catch {
				// already linked
			}
		}
	}
	if (Array.isArray(params.oast_token_ids)) {
		for (const tokenId of params.oast_token_ids) {
			const hits = listOastInteractions(db, {
				tokenId: Number(tokenId),
				limit: 50,
			});
			for (const hit of hits) {
				try {
					attachCaseEvidence(db, {
						caseId,
						kind: "oast_interaction",
						evidenceId: hit.id,
						role: "proof",
						actor: "agent",
					});
				} catch {
					// already linked
				}
			}
		}
	}
	const inputs = {
		...(params.expectation === undefined
			? {}
			: { expectation: params.expectation }),
		...(params.min_repetitions === undefined
			? {}
			: { min_repetitions: params.min_repetitions }),
		...(params.prior_normalized_hash === undefined
			? {}
			: { prior_normalized_hash: params.prior_normalized_hash }),
		...(params.min_interactions === undefined
			? {}
			: { min_interactions: params.min_interactions }),
		...(params.window_ms === undefined ? {} : { window_ms: params.window_ms }),
		...(params.oast_token_ids === undefined
			? {}
			: { oast_token_ids: params.oast_token_ids }),
		...(params.control_oast_token_ids === undefined
			? {}
			: { control_oast_token_ids: params.control_oast_token_ids }),
		...(params.dom_sink_event_ids === undefined
			? {}
			: { dom_sink_event_ids: params.dom_sink_event_ids }),
		control_flow_ids: flowIdsFor("control"),
		probe_flow_ids: flowIdsFor("probe"),
		...(refs.fixed_probe === undefined
			? {}
			: { fixed_probe_flow_ids: flowIdsFor("fixed_probe") }),
		...(refs.positive_control === undefined
			? {}
			: { positive_control_flow_ids: flowIdsFor("positive_control") }),
	};
	const evaluate =
		params.mode === "fixed" ? evaluateFixedRule : evaluateVerdictRule;
	return evaluate(db, blobStore, {
		caseId,
		ruleId: String(params.rule_id),
		inputs,
		actor: "agent",
	});
}
