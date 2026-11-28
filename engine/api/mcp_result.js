// Shared result helpers for the MCP tools.
//
// MCP distinguishes protocol failures from tool failures: a tool-level
// failure answers with a normal result and `isError: true`, so the client
// can show the message without losing the session.

/**
 * A successful tool result carrying a JSON payload.
 * @param {unknown} value
 * @returns {{ content: Array<{ type: "text", text: string }> }}
 */
export function jsonResult(value) {
	return {
		content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
	};
}

/**
 * A tool-level failure: the message is plain text, not JSON.
 * @param {string} message
 * @returns {{ content: Array<{ type: "text", text: string }>, isError: true }}
 */
export function errorResult(message) {
	return { content: [{ type: "text", text: message }], isError: true };
}
