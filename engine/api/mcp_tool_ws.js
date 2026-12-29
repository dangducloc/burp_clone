// The WebSocket evidence read tool (Stage 5.4). Read-only over stored rows:
// no tool opens a socket or sends a frame — the WS Repeater is operator-only
// by design (I-44), and the all-tools guard pins that.
import { z } from "zod";
import { getFlow, listWsMessages } from "../store/repo.js";
import { redactText } from "../tools/redact.js";
import { errorResult, jsonListResult } from "./mcp_result.js";

/** Cap on a single redacted text preview inside the summary. */
const PREVIEW_MAX_CHARS = 2048;

/**
 * get_ws_messages — bounded summaries of one upgraded flow's frames.
 * @param {import("@modelcontextprotocol/sdk/server/mcp.js").McpServer} server
 * @param {{ db: import("better-sqlite3").Database }} ctx
 */
export function registerWsMessagesTool(server, { db }) {
	server.registerTool(
		"get_ws_messages",
		{
			title: "Get WebSocket messages",
			description:
				"List the recorded WebSocket messages of one upgraded flow (proxy " +
				"tunnel, interception or WS Repeater session) as bounded summaries: " +
				"direction, opcode name, size, disposition, note, timestamp and a " +
				"redacted text preview (binary frames report their size, never bytes).",
			inputSchema: {
				flow_id: z.number().int().positive(),
				limit: z.number().int().min(1).max(1000).default(100),
				offset: z.number().int().min(0).default(0),
			},
		},
		async ({ flow_id, limit, offset }) => {
			const flow = getFlow(db, flow_id);
			if (flow === undefined) {
				return errorResult("not found");
			}
			const messages = listWsMessages(db, flow_id, { limit, offset }).map(
				(row) => {
					const payload = row.payload ?? Buffer.alloc(0);
					// Stage 1.2 boundary: text previews are redacted on egress;
					// binary frames are summarized by size — bytes never leave.
					const isText =
						row.opcode !== 2 &&
						Buffer.from(payload.toString("utf8"), "utf8").equals(payload);
					const preview = isText
						? redactText(payload.toString("utf8")).text.slice(
								0,
								PREVIEW_MAX_CHARS,
							)
						: null;
					return {
						id: row.id,
						direction: row.direction,
						opcode: row.opcode,
						size: row.size,
						disposition: row.disposition ?? "forwarded",
						via: row.via ?? null,
						note: row.note,
						ts_ms: row.ts_ms,
						...(preview === null ? {} : { text_preview: preview }),
					};
				},
			);
			return jsonListResult(messages);
		},
	);
}
