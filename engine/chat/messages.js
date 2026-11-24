// Persistence-facing message helpers for ChatManager.
//
// Past assistant tool rounds collapse to a short note because tool outputs are
// not persisted; a tool-call message without its tool-result breaks provider
// pairing. REST serialization parses the JSON columns once, at the boundary.

/**
 * Rebuilds provider messages from persisted rows.
 * @param {import("../store/repo.js").ChatMessageRow[]} rows
 * @returns {object[]}
 */
export function buildHistory(rows) {
	/** @type {object[]} */
	const messages = [];
	for (const row of rows) {
		if (row.role === "user") {
			messages.push({ role: "user", content: row.content });
		} else {
			const calls =
				row.tool_calls === null
					? []
					: /** @type {{ name: string }[]} */ (JSON.parse(row.tool_calls));
			messages.push({
				role: "assistant",
				content:
					row.content !== ""
						? row.content
						: `(previous turn used ${calls.length} tool call(s))`,
			});
		}
	}
	return messages;
}

/**
 * REST-facing message shape: JSON columns parsed, ids/numbers as-is.
 * @param {import("../store/repo.js").ChatMessageRow} row
 */
export function serializeMessage(row) {
	return {
		id: row.id,
		ts_ms: row.ts_ms,
		role: row.role,
		content: row.content,
		tool_calls: row.tool_calls === null ? [] : JSON.parse(row.tool_calls),
		usage: row.usage === null ? null : JSON.parse(row.usage),
		pinned_flow_ids:
			row.pinned_flow_ids === null ? [] : JSON.parse(row.pinned_flow_ids),
	};
}
