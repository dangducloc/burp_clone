// Browser-backed SPA discovery MCP tool. The composition root supplies the
// browser capability; without it the tool fails closed rather than falling
// back to non-browser crawling.
import { z } from "zod";
import { errorResult, jsonResult } from "./mcp_result.js";

/** @param {import("@modelcontextprotocol/sdk/server/mcp.js").McpServer} server @param {{ discovery?: (input: any) => Promise<unknown> }} ctx */
export function registerSpaTools(server, { discovery }) {
	server.registerTool(
		"discover_spa",
		{
			title: "Discover SPA routes",
			description:
				"Use a dedicated Chromium/CDP session to load bounded same-origin pages and collect actual XHR/fetch/resource routes. No clicking or form submission; every request is scope-checked, budgeted, audited, and cancellable.",
			inputSchema: {
				target_url: z.string().url().max(2048),
				max_pages: z.number().int().min(1).max(10).default(3),
				max_requests: z.number().int().min(1).max(200).default(50),
				timeout_ms: z.number().int().min(1000).max(60000).default(10000),
				case_id: z.number().int().positive().optional(),
			},
		},
		async ({ target_url, max_pages, max_requests, timeout_ms, case_id }) => {
			if (discovery === undefined) {
				return errorResult("discovery-not-configured");
			}
			try {
				return jsonResult(
					await discovery({
						targetUrl: target_url,
						maxPages: max_pages,
						maxRequests: max_requests,
						timeoutMs: timeout_ms,
						...(case_id !== undefined ? { caseId: case_id } : {}),
						actor: "agent",
					}),
				);
			} catch (err) {
				return errorResult(err instanceof Error ? err.message : String(err));
			}
		},
	);
}
