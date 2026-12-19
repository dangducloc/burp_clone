// Browser-backed SPA discovery. A dedicated CDP session loads only same-origin
// documents, reads anchor hrefs, and intercepts every resource request before
// it reaches the network. There are no clicks and no form submissions.

import { attachCaseEvidence } from "../cases/service.js";
import {
	consumeNetworkRequest,
	createExecutionContext,
} from "../pipeline/execution.js";
import { matchScope } from "../pipeline/scope.js";
import {
	addAuditEntry,
	findFlowForUrl,
	listScopeRules,
} from "../store/repo.js";

/**
 * @typedef {Object} SpaPauseInfo
 * @property {string | null} tabId
 * @property {string | null} frameId
 * @property {string} requestId
 * @property {string} url
 * @property {string} method
 * @property {string | null} resourceType
 */

/**
 * @typedef {Object} SpaSession
 * @property {(handler: (info: SpaPauseInfo) => Promise<"continue" | "fail">) => void} onPausedRequest
 * @property {(url: string) => Promise<void>} navigate
 * @property {(timeoutMs?: number) => Promise<void>} waitForLoad
 * @property {() => Promise<string[]>} collectLinks
 * @property {() => Promise<void>} close
 */

/**
 * Scope uses the engine's stored RE2 rules; host-only shortcuts are forbidden.
 * @param {import("better-sqlite3").Database} db
 * @param {string} url
 */
export function spaUrlInScope(db, url) {
	try {
		const parsed = new URL(url);
		const rules = listScopeRules(db);
		if (!rules.some((rule) => rule.enabled === 1 && rule.kind === "include")) {
			return false;
		}
		return matchScope(
			rules,
			parsed.hostname,
			`${parsed.pathname}${parsed.search}`,
		);
	} catch {
		return false;
	}
}

/** @param {URL} a @param {URL} b */
function sameOrigin(a, b) {
	return a.origin === b.origin;
}

/**
 * Runs a bounded discovery session. Navigation and every allowed resource are
 * charged to one execution context; refused requests open no proxy flow.
 * @param {import("better-sqlite3").Database} db
 * @param {{ targetUrl: string, maxPages?: number, maxRequests?: number, timeoutMs?: number, caseId?: number, actor?: "user" | "agent", signal?: AbortSignal, session: SpaSession }} input
 */
export async function discoverSpa(db, input) {
	const target = new URL(input.targetUrl);
	const maxPages = input.maxPages ?? 3;
	const maxRequests = input.maxRequests ?? 50;
	const timeoutMs = input.timeoutMs ?? 10000;
	const execution = createExecutionContext({
		actor: input.actor ?? "user",
		source: "spa-discovery",
		maxRequests,
		...(input.signal === undefined ? {} : { signal: input.signal }),
	});
	/** @type {Array<Record<string, any>>} */
	const allowed = [];
	/** @type {Array<Record<string, any>>} */
	const blocked = [];
	const visited = new Set();
	const queue = [target.href];
	/** @type {string[]} */
	const pages = [];

	input.session.onPausedRequest(async (info) => {
		if (execution.signal?.aborted) return "fail";
		let parsed;
		try {
			parsed = new URL(info.url);
		} catch {
			blocked.push({ ...info, reason: "invalid-url" });
			return "fail";
		}
		if (!sameOrigin(parsed, target) || !spaUrlInScope(db, info.url)) {
			blocked.push({ ...info, reason: "out-of-scope" });
			return "fail";
		}
		try {
			consumeNetworkRequest(db, execution, {
				host: parsed.hostname,
				port:
					parsed.port === ""
						? parsed.protocol === "https:"
							? 443
							: 80
						: Number(parsed.port),
				path: `${parsed.pathname}${parsed.search}`,
			});
		} catch {
			blocked.push({ ...info, reason: "request-budget" });
			return "fail";
		}
		const flow = findFlowForUrl(db, info.url);
		allowed.push({ ...info, flow_id: flow?.id ?? null });
		addAuditEntry(db, {
			actor: execution.actor,
			action: "spa-discovery-request",
			params: JSON.stringify({
				run_id: execution.runId,
				request_id: info.requestId,
				method: info.method,
				resource_type: info.resourceType,
				url: info.url,
				...(flow?.id !== undefined ? { flow_id: flow.id } : {}),
			}),
			resultSummary: `allowed ${info.method} ${info.resourceType ?? "request"}`,
			...(flow?.id !== undefined ? { flowId: flow.id } : {}),
		});
		return "continue";
	});

	try {
		await runNavigation();
	} finally {
		await input.session.close().catch(() => {});
	}

	async function runNavigation() {
		while (queue.length > 0 && pages.length < maxPages) {
			if (execution.signal?.aborted || execution.cutReason !== undefined) break;
			const url = queue.shift();
			if (url === undefined || visited.has(url)) continue;
			visited.add(url);
			let parsed;
			try {
				parsed = new URL(url);
			} catch {
				continue;
			}
			if (!sameOrigin(parsed, target) || !spaUrlInScope(db, url)) {
				blocked.push({
					url,
					method: "GET",
					resourceType: "Document",
					reason: "out-of-scope",
				});
				continue;
			}
			try {
				// Register first: a loopback page can fire load before Page.navigate
				// returns, which would otherwise leave this waiter stuck until timeout.
				await Promise.all([
					input.session.waitForLoad(timeoutMs),
					input.session.navigate(url),
				]);
				pages.push(url);
				// Let post-load XHR/fetch traffic land before moving on.
				await new Promise((resolve) => setTimeout(resolve, 150));
				for (const link of await input.session.collectLinks()) {
					try {
						const parsedLink = new URL(link);
						if (
							sameOrigin(parsedLink, target) &&
							spaUrlInScope(db, link) &&
							!visited.has(parsedLink.href)
						) {
							queue.push(parsedLink.href);
						}
					} catch {
						// unparseable page data is untrusted and ignored
					}
				}
			} catch (err) {
				blocked.push({
					url,
					method: "GET",
					resourceType: "Document",
					reason: err instanceof Error ? err.message : String(err),
				});
			}
		}
	}

	if (input.caseId !== undefined) {
		for (const request of allowed) {
			if (request.flow_id === null) continue;
			await attachCaseEvidence(db, {
				caseId: input.caseId,
				kind: "flow",
				evidenceId: request.flow_id,
				role: "proof",
				note: "spa-discovery",
				actor: input.actor ?? "user",
			});
		}
	}

	addAuditEntry(db, {
		actor: execution.actor,
		action: "spa-discovery",
		params: JSON.stringify({
			run_id: execution.runId,
			target_origin: target.origin,
			pages: pages.length,
			allowed_requests: allowed.length,
			blocked_requests: blocked.length,
			...(execution.cutReason === undefined
				? {}
				: { cut_reason: execution.cutReason }),
		}),
		resultSummary: `SPA discovery: ${pages.length} page(s), ${allowed.length} allowed, ${blocked.length} blocked`,
	});
	return {
		target_origin: target.origin,
		pages,
		requests: allowed,
		blocked,
		requests_allowed: allowed.length,
		requests_blocked: blocked.length,
		navigation_limit: maxPages,
		request_limit: maxRequests,
		...(execution.cutReason === undefined
			? {}
			: { cut: true, cut_reason: execution.cutReason }),
	};
}
