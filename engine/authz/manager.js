// Authorization comparison matrix. One captured request is replayed as
// anonymous and as explicit roles. The shared sender remains the only network
// path: every run is scope-checked, budgeted, audited, and cancellable.
import { createHash } from "node:crypto";
import { flowMessage } from "../api/rest_serialize.js";
import { attachCaseEvidence } from "../cases/service.js";
import { parseResponse } from "../http/parser.js";
import { createExecutionContext } from "../pipeline/execution.js";
import { sendRaw } from "../pipeline/sender.js";
import { addAuditEntry, getFlow } from "../store/repo.js";
import { compareMessages } from "../tools/comparer.js";
import { stripCredentials, withRoleCredentials } from "./request.js";

/**
 * @typedef {Object} AuthzRole
 * @property {string} name - operator-facing name only; never a credential
 * @property {Record<string, string>} headers - applied to the stripped request
 */

/**
 * @typedef {Object} AuthzRunInput
 * @property {number} baselineFlowId
 * @property {AuthzRole[]} roles
 * @property {number} [caseId] - attach divergent flows as proof evidence
 * @property {"user" | "agent"} [actor]
 * @property {AbortSignal} [signal]
 * @property {import("../pipeline/hooks.js").HookRegistry} [hooks]
 * @property {number} [timeoutMs]
 */

/**
 * @param {Buffer} raw
 */
function responseMetrics(raw) {
	const parsed = parseResponse(raw);
	return {
		body_len: parsed.bodyRaw.length,
		sha256: createHash("sha256").update(raw).digest("hex"),
	};
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {{ flowId: number }} result
 * @param {string} roleName
 * @param {number} caseId
 * @param {string} actor
 */
async function attachDivergent(db, result, roleName, caseId, actor) {
	return attachCaseEvidence(db, {
		caseId,
		kind: "flow",
		evidenceId: result.flowId,
		role: "proof",
		note: `authz-matrix:${roleName}`,
		actor,
	});
}

/**
 * Runs the matrix. Credential header values are never returned, logged in
 * matrix params, or copied into case evidence notes.
 * @param {import("better-sqlite3").Database} db
 * @param {import("../store/blobs.js").BlobStore | null} blobStore
 * @param {AuthzRunInput} input
 */
export async function runAuthzMatrix(db, blobStore, input) {
	if (input.roles.length === 0)
		throw new Error("at least one role is required");
	const names = input.roles.map((role) => role.name);
	if (new Set(names).size !== names.length) {
		throw new Error("role names must be unique");
	}
	const baselineRequest = flowMessage(
		db,
		blobStore,
		input.baselineFlowId,
		"req",
	);
	if (baselineRequest === null) throw new Error("baseline flow not found");
	// Stage 0.2: the baseline flow pins the target origin — replaying over a
	// guessed scheme would silently downgrade https to http
	const baselineFlow = getFlow(db, input.baselineFlowId);
	const baselineScheme = baselineFlow?.scheme === "https" ? "https" : "http";
	const baselinePort = baselineFlow?.port;
	const baselineResponse =
		flowMessage(db, blobStore, input.baselineFlowId, "res") ?? Buffer.alloc(0);
	const baselineParsed = parseResponse(baselineResponse);
	const execution = createExecutionContext({
		actor: input.actor ?? "user",
		source: "authz-matrix",
		maxRequests: input.roles.length + 1,
		...(input.signal === undefined ? {} : { signal: input.signal }),
	});
	const baselineMetrics = responseMetrics(baselineResponse);

	/** @type {Array<Record<string, any>>} */
	const runs = [];
	/** @type {Array<{ role: string, error: string }>} */
	const errors = [];
	/**
	 * @param {string} role
	 * @param {Buffer} raw
	 */
	const runOne = async (role, raw) => {
		const result = await sendRaw({
			db,
			blobStore,
			raw,
			source: "authz",
			execution,
			scheme: baselineScheme,
			...(baselinePort !== undefined ? { port: baselinePort } : {}),
			timeoutMs: input.timeoutMs,
			...(input.hooks === undefined ? {} : { hooks: input.hooks }),
		});
		const parsed = parseResponse(result.resRaw);
		const metrics = responseMetrics(result.resRaw);
		// Compare semantic response bodies, not volatile transport headers such
		// as Date; status and body length are still reported separately.
		const comparison = compareMessages(
			baselineParsed.bodyRaw,
			parsed.bodyRaw,
		).summary;
		const divergent =
			result.status !== null &&
			(result.status !== baselineParsed.statusCode ||
				metrics.body_len !== baselineMetrics.body_len ||
				!comparison.equal);
		/** @type {Record<string, any>} */
		const run = {
			role,
			flow_id: result.flowId,
			status: result.status,
			...metrics,
			comparison,
			divergent,
		};
		runs.push(run);
		if (divergent && input.caseId !== undefined) {
			const evidence = await attachDivergent(
				db,
				result,
				role,
				input.caseId,
				input.actor ?? "user",
			);
			run.evidence_link_id = evidence.evidence.at(-1)?.id ?? null;
		}
		return run;
	};

	try {
		await runOne("anonymous", stripCredentials(baselineRequest));
		for (const role of input.roles) {
			await runOne(
				role.name,
				withRoleCredentials(baselineRequest, role.headers),
			);
		}
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		errors.push({
			role:
				runs.length === 0 ? "anonymous" : (names[runs.length - 1] ?? "role"),
			error: message,
		});
	}

	addAuditEntry(db, {
		actor: input.actor ?? "user",
		action: "authz-matrix",
		params: JSON.stringify({
			run_id: execution.runId,
			baseline_flow_id: input.baselineFlowId,
			roles: names,
			results: runs.map((run) => ({
				role: run.role,
				flow_id: run.flow_id,
				status: run.status,
				divergent: run.divergent,
			})),
			...(errors.length > 0 ? { errors } : {}),
			...(execution.cutReason === undefined
				? {}
				: { cut_reason: execution.cutReason }),
		}),
		resultSummary: `authorization matrix: ${runs.length} run(s), ${runs.filter((run) => run.divergent).length} divergent`,
		flowId: input.baselineFlowId,
	});
	if (errors.length > 0) {
		throw new Error(
			`authorization matrix stopped: ${errors[0]?.error ?? "send failed"}`,
		);
	}
	return {
		baseline_flow_id: input.baselineFlowId,
		baseline: baselineMetrics,
		runs,
		requests: execution.networkRequests,
		...(execution.cutReason === undefined
			? {}
			: { cut: true, cut_reason: execution.cutReason }),
	};
}
