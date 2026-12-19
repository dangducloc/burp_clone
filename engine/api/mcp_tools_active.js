// MCP tools that touch traffic or write state (M12) — extracted from
// mcp_server.js so no file crosses the 400-line rule. Sending goes through the
// shared sender, so the ADR-9 tier-2 scope block and the audit log apply.
import { z } from "zod";
import { decodedBody, FLOW_VIEW_MAX_OUTPUT_LENGTH } from "../http/flow_view.js";
import { parseResponse } from "../http/parser.js";
import {
	FrozenError,
	InvalidRequestError,
	NetworkBudgetError,
	OutOfScopeError,
	sendRaw,
	TargetAmbiguousError,
} from "../pipeline/sender.js";
import { decodeText } from "../store/blobs.js";
import {
	addAuditEntry,
	getFlow,
	getFlowBody,
	listFlows,
	savePassiveFindings,
} from "../store/repo.js";
import { runPassiveChecks } from "../tools/passive/index.js";

const SEND_SHAPE = {
	request_b64: z
		.string()
		.max(4 * 1024 * 1024)
		.describe("full request wire bytes (head + body), base64-encoded"),
	// no default on purpose (Stage 0.2): an origin-form request without an
	// explicit scheme is refused `target-ambiguous` instead of guessing http
	scheme: z.enum(["http", "https"]).optional(),
	port: z.number().int().min(1).max(65535).optional(),
	timeout_ms: z.number().int().min(100).max(30000).default(10000),
};

/**
 * The port a scheme implies when neither the request nor the caller states one.
 * The raw tool accepts a bare `Host:` header, so `scheme: "https"` without a
 * port hint must not fall through to the sender's http-default 80.
 * @param {"http" | "https"} scheme
 */
function defaultPortFor(scheme) {
	return scheme === "https" ? 443 : 80;
}

/**
 * Registers the traffic-touching / state-writing tools on an MCP server.
 * @param {import("@modelcontextprotocol/sdk/server/mcp.js").McpServer} server
 * @param {{ db: import("better-sqlite3").Database, blobStore: import("../store/blobs.js").BlobStore | null, hooks?: import("../pipeline/hooks.js").HookRegistry, gate?: (tool: string) => { content: Array<{ type: "text", text: string }>, isError: true } | null }} ctx
 */
export function registerActiveTools(server, { db, blobStore, hooks, gate }) {
	/** Standalone servers gate the engine tools; null = may run (Stage 0.6). */
	const noGate = /** @param {string} _tool */ (_tool) => null;
	const refuse = gate ?? noGate;
	server.registerTool(
		"send_request",
		{
			title: "Send raw request",
			description:
				"Send a raw HTTP request exactly as written (Repeater). Scope-enforced: out-of-scope hosts are rejected by the engine, and the flow is recorded like any other.",
			inputSchema: SEND_SHAPE,
		},
		async ({ request_b64, scheme, port, timeout_ms }) => {
			const refused = refuse("send_request");
			if (refused !== null) return refused;
			const raw = Buffer.from(request_b64, "base64");
			try {
				const { flowId, status, target } = await sendRaw({
					db,
					blobStore,
					raw,
					// MCP traffic is agent-driven — it must be visible as such in
					// the history, not as a repeater click
					source: "agent",
					scheme,
					...(hooks === undefined ? {} : { hooks }),
					...(port !== undefined ? { port } : {}),
					timeoutMs: timeout_ms,
				});
				// every write action leaves an audit trail (PLAN.md §5)
				addAuditEntry(db, {
					actor: "agent",
					action: "mcp-send",
					params: JSON.stringify({
						flow_id: flowId,
						bytes: raw.length,
						scheme: target.scheme,
						port: target.port,
					}),
					resultSummary: `sent via MCP, status ${status ?? "none"}`,
					flowId,
				});
				return {
					content: [
						{
							type: "text",
							text: JSON.stringify(
								{ flow_id: flowId, status, resolved_target: target },
								null,
								2,
							),
						},
					],
				};
			} catch (err) {
				const message =
					err instanceof TargetAmbiguousError
						? err.message
						: err instanceof FrozenError
							? // Stage 1.4: the operator freeze refuses agent sends —
								// the message names the level and the way out
								err.message
							: err instanceof OutOfScopeError
								? `out-of-scope: ${err.target.host}:${err.target.port}${err.target.path}`
								: err instanceof InvalidRequestError
									? `invalid request: ${err.message}`
									: `send failed: ${err instanceof Error ? err.message : String(err)}`;
				return { content: [{ type: "text", text: message }], isError: true };
			}
		},
	);

	server.registerTool(
		"run_passive_scan",
		{
			title: "Run passive scan",
			description:
				"Run read-only passive checks (missing security headers, cookie flags, version disclosure) over stored flows and store the findings. Sends nothing.",
			inputSchema: {
				ids: z.array(z.number().int().positive()).max(1000).optional(),
				limit: z.number().int().min(1).max(1000).default(200),
			},
		},
		async ({ ids, limit }) => {
			/** @type {import("../store/repo.js").FlowRow[]} */
			const flows =
				ids === undefined
					? listFlows(db, { limit }).filter((f) => f.res_head !== null)
					: /** @type {import("../store/repo.js").FlowRow[]} */ (
							ids
								.map((id) => getFlow(db, id))
								.filter((f) => f !== undefined && f.res_head !== null)
						);
			/** @type {Record<string, unknown>[]} */
			const results = [];
			for (const flow of flows) {
				if (flow.res_head === null) continue;
				const res = parseResponse(flow.res_head);
				const body = getFlowBody(db, blobStore, flow.id, "res");
				let bodyText = "";
				if (body !== null && body.length > 0) {
					const decoded = decodedBody(flow, "res", body, {
						maxOutputLength: FLOW_VIEW_MAX_OUTPUT_LENGTH,
					});
					const text = decoded.error === null ? decodeText(decoded.body) : null;
					if (text !== null) bodyText = text;
				}
				const findings = runPassiveChecks(res, bodyText, {
					scheme: flow.scheme === "https" ? "https" : "http",
				});
				savePassiveFindings(db, flow.id, findings);
				results.push({ flow_id: flow.id, findings });
			}
			return {
				content: [
					{
						type: "text",
						text: JSON.stringify({ scanned: results.length, results }, null, 2),
					},
				],
			};
		},
	);

	// ---- crawl_target: discover endpoints from a starting URL -------------

	// href/action values may be double-quoted, single-quoted or unquoted;
	// ecommerce-style markup writes `<a href=/product?productId=1>` with no
	// quotes at all (seen live on the Web Security Academy labs).
	const LINK_RX = /<a\s+[^>]*?href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi;
	const FORM_RX =
		/<form\s+[^>]*?action\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi;

	/**
	 * Decodes the entities HTML normally uses inside attribute values. A raw
	 * `&amp;` must become `&` before the URL is queued, or the query is split.
	 * @param {string} value
	 * @returns {string}
	 */
	function decodeAttrEntities(value) {
		return value.replace(
			/&(?:amp|lt|gt|quot|apos|#x?[0-9a-f]+|#\d+);/gi,
			(entity) => {
				const lower = entity.toLowerCase();
				if (lower === "&amp;") return "&";
				if (lower === "&lt;") return "<";
				if (lower === "&gt;") return ">";
				if (lower === "&quot;") return '"';
				if (lower === "&apos;") return "'";
				const digits = lower.startsWith("#x")
					? Number.parseInt(lower.slice(2), 16)
					: lower.startsWith("#")
						? Number.parseInt(lower.slice(1), 10)
						: Number.NaN;
				return Number.isFinite(digits) ? String.fromCodePoint(digits) : entity;
			},
		);
	}

	/**
	 * Resolve a possibly-relative URL against a base URL.
	 * @param {string} base
	 * @param {string} href
	 * @returns {URL | null}
	 */
	function resolveUrl(base, href) {
		try {
			return new URL(decodeAttrEntities(href), base);
		} catch {
			return null;
		}
	}

	/**
	 * Extract same-origin HTTP(S) URLs from HTML body text. Origin equality
	 * (not host+port) keeps a same-host http link out of an https crawl — the
	 * default ports of the two schemes both render as `""` on a URL object.
	 * @param {string} html
	 * @param {string} baseUrl
	 * @returns {string[]}
	 */
	function extractUrls(html, baseUrl) {
		const base = new URL(baseUrl);
		const found = new Set();
		for (const rx of [LINK_RX, FORM_RX]) {
			for (const m of html.matchAll(rx)) {
				const value = m[1] ?? m[2] ?? m[3];
				if (value === undefined) continue;
				const u = resolveUrl(base.href, value);
				if (
					u !== null &&
					(u.protocol === "http:" || u.protocol === "https:") &&
					u.origin === base.origin
				) {
					found.add(u.href);
				}
			}
		}
		return [...found];
	}

	server.registerTool(
		"crawl_target",
		{
			title: "Crawl target",
			description:
				"Discover endpoints by crawling a target URL. Sends GET requests only, " +
				"stays within the same origin and the configured scope, and stores every " +
				"discovered flow as a recorded request. Read-only discovery — no payloads, " +
				"no state-changing methods.",
			inputSchema: {
				target_url: z
					.string()
					.url()
					.max(2048)
					.describe("Starting URL, e.g. https://demo.testfire.net/"),
				max_depth: z
					.number()
					.int()
					.min(1)
					.max(5)
					.default(2)
					.describe("Maximum link depth from the start URL."),
				max_pages: z
					.number()
					.int()
					.min(1)
					.max(100)
					.default(30)
					.describe("Maximum pages to fetch."),
			},
		},
		async ({ target_url, max_depth, max_pages }) => {
			const refused = refuse("crawl_target");
			if (refused !== null) return refused;
			const start = new URL(target_url);
			const visited = new Set();
			const queue = [{ url: target_url, depth: 0 }];
			const crawled = [];
			const failed = [];
			let attempts = 0;
			let budgetCut = false;

			// max_pages bounds every network attempt, not just successful pages.
			while (queue.length > 0 && attempts < max_pages) {
				const item = queue.shift();
				if (item === undefined) continue;
				const { url, depth } = item;
				if (visited.has(url)) continue;
				visited.add(url);

				const parsed = new URL(url);
				if (parsed.origin !== start.origin) continue;
				attempts += 1;

				try {
					const scheme = parsed.protocol === "https:" ? "https" : "http";
					const { flowId, status } = await sendRaw({
						db,
						blobStore,
						raw: Buffer.from(
							`GET ${parsed.pathname}${parsed.search} HTTP/1.1\r\nHost: ${parsed.host}\r\nConnection: close\r\n\r\n`,
							"latin1",
						),
						source: "agent",
						scheme,
						...(hooks === undefined ? {} : { hooks }),
						// a default-port URL carries no explicit port; the sender
						// would otherwise fall through to its http-default 80
						...(parsed.port !== ""
							? { port: Number(parsed.port) }
							: { port: defaultPortFor(scheme) }),
						timeoutMs: 10000,
					});
					const flow = getFlow(db, flowId);
					if (flow === undefined) continue;
					crawled.push({ flow_id: flowId, url, status, depth });

					if (depth < max_depth) {
						const body = getFlowBody(db, blobStore, flowId, "res");
						if (body !== null && body.length > 0) {
							const decoded = decodedBody(flow, "res", body, {
								maxOutputLength: FLOW_VIEW_MAX_OUTPUT_LENGTH,
							});
							const text =
								decoded.error === null ? (decodeText(decoded.body) ?? "") : "";
							for (const next of extractUrls(text, url)) {
								if (!visited.has(next)) {
									queue.push({ url: next, depth: depth + 1 });
								}
							}
						}
					}
				} catch (err) {
					// a crawl must not pretend success: an unreachable or
					// out-of-scope URL is reported, not swallowed
					failed.push({
						url,
						error: err instanceof Error ? err.message : String(err),
					});
					if (err instanceof NetworkBudgetError) {
						budgetCut = true;
						break;
					}
				}
			}

			return {
				content: [
					{
						type: "text",
						text: JSON.stringify(
							{
								target: target_url,
								attempted: attempts,
								crawled: crawled.length,
								results: crawled,
								...(failed.length > 0 ? { errors: failed } : {}),
								...(budgetCut
									? {
											cut: true,
											cut_reason: "network request budget exhausted",
										}
									: {}),
							},
							null,
							2,
						),
					},
				],
			};
		},
	);
}
