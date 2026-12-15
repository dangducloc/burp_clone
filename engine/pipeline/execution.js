import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { addAuditEntry } from "../store/repo.js";
import { NetworkBudgetError } from "./send_errors.js";

const currentExecution = new AsyncLocalStorage();

/**
 * Engine-owned authority for one unit of work. Budget and cancellation travel
 * out of band: MCP/tool arguments can never raise them.
 * @typedef {Object} ExecutionContext
 * @property {"user" | "agent" | "system"} actor
 * @property {string} source
 * @property {string} runId
 * @property {number | null} maxRequests
 * @property {number} networkRequests
 * @property {AbortSignal} [signal]
 * @property {string} [cutReason]
 */

/**
 * @param {{ actor?: "user" | "agent" | "system", source?: string, runId?: string, maxRequests?: number | null, signal?: AbortSignal }} [opts]
 * @returns {ExecutionContext}
 */
export function createExecutionContext(opts = {}) {
	return {
		actor: opts.actor ?? "user",
		source: opts.source ?? "unknown",
		runId: opts.runId ?? randomUUID(),
		maxRequests: opts.maxRequests ?? null,
		networkRequests: 0,
		...(opts.signal === undefined ? {} : { signal: opts.signal }),
	};
}

/**
 * Uses the caller's explicit context, then the ambient MCP context, and only
 * then creates an unbounded context for an ordinary UI/engine action.
 * @param {ExecutionContext | undefined} candidate
 * @param {string} source
 * @returns {ExecutionContext}
 */
export function resolveExecutionContext(candidate, source) {
	if (candidate !== undefined) return candidate;
	const ambient = currentExecution.getStore();
	if (ambient !== undefined) return ambient;
	return createExecutionContext({
		actor: source === "agent" ? "agent" : "user",
		source,
	});
}

/**
 * Runs a tool call with engine-owned authority. Script arguments never carry
 * this object, so a model cannot forge a larger budget or another run id.
 * @template T
 * @param {ExecutionContext} context
 * @param {() => T} fn
 * @returns {T}
 */
export function runWithExecutionContext(context, fn) {
	return currentExecution.run(context, fn);
}

/**
 * Charges one actual request after scope succeeds and before a socket opens.
 * @param {import("better-sqlite3").Database} db
 * @param {ExecutionContext} context
 * @param {{ host: string, port: number, path: string }} target
 */
export function consumeNetworkRequest(db, context, target) {
	if (
		context.maxRequests !== null &&
		context.networkRequests >= context.maxRequests
	) {
		context.cutReason ??= `send budget exhausted (${context.maxRequests})`;
		addAuditEntry(db, {
			actor: context.actor,
			action: "network-budget-exceeded",
			params: JSON.stringify({
				run_id: context.runId,
				source: context.source,
				host: target.host,
				port: target.port,
				path: target.path,
				max_requests: context.maxRequests,
			}),
			resultSummary: `blocked by network budget after ${context.networkRequests} request(s)`,
		});
		throw new NetworkBudgetError(context.maxRequests);
	}
	context.networkRequests += 1;
}

/**
 * Writes the uniform terminal audit for every flow that reached the network.
 * Tool-specific summaries (mcp-send, macro-run, …) remain separate.
 * @param {import("better-sqlite3").Database} db
 * @param {ExecutionContext} context
 * @param {number} flowId
 * @param {{ status: number | null, error?: string }} outcome
 */
export function auditNetworkRequest(db, context, flowId, outcome) {
	addAuditEntry(db, {
		actor: context.actor,
		action: "network-request",
		params: JSON.stringify({
			run_id: context.runId,
			source: context.source,
			flow_id: flowId,
			request_number: context.networkRequests,
			status: outcome.status,
			...(outcome.error === undefined ? {} : { error: outcome.error }),
		}),
		resultSummary:
			outcome.error === undefined
				? `request completed with status ${outcome.status ?? "none"}`
				: `request ended: ${outcome.error}`,
		flowId,
	});
}
