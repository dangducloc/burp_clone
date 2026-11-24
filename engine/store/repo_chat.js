// Chat sessions and messages (M8/M11 + selectable agent definitions).
// Split out of repo.js by table group so no file crosses the 400-line rule;
// re-exported from ../repo.js (the public path).

/**
 * @typedef {Object} ChatSessionRow
 * @property {number} id
 * @property {number} created_ms
 * @property {string} title
 * @property {"readonly" | "write"} mode - M11: write mode unlocks send_request
 * @property {number} write_used - approved sends against the write budget
 * @property {number} write_limit - max approved sends per session
 * @property {number | null} agent_id - selected agent definition
 */

/**
 * @typedef {Object} ChatMessageRow
 * @property {number} id
 * @property {number} session_id
 * @property {number} ts_ms
 * @property {"user" | "assistant"} role
 * @property {string} content
 * @property {string | null} tool_calls - JSON array [{id, name, input, bytes}]
 * @property {string | null} usage - JSON {promptTokens, completionTokens}
 * @property {string | null} pinned_flow_ids - JSON array of flow ids
 */

/**
 * @param {import("better-sqlite3").Database} db
 * @param {{ title?: string, tsMs?: number, agentId?: number | null }} [opts]
 * @returns {ChatSessionRow}
 */
export function createChatSession(db, opts = {}) {
	const row = {
		created_ms: opts.tsMs ?? Date.now(),
		title: opts.title ?? "",
	};
	const id = Number(
		db
			.prepare(
				"INSERT INTO chat_session (created_ms, title, agent_id) VALUES (@created_ms, @title, @agent_id)",
			)
			.run({ ...row, agent_id: opts.agentId ?? null }).lastInsertRowid,
	);
	return /** @type {ChatSessionRow} */ (getChatSession(db, id));
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {number} [limit]
 * @returns {ChatSessionRow[]}
 */
export function listChatSessions(db, limit = 100) {
	return /** @type {ChatSessionRow[]} */ (
		db
			.prepare(
				"SELECT * FROM chat_session ORDER BY created_ms DESC, id DESC LIMIT ?",
			)
			.all(limit)
	);
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {number} id
 * @returns {ChatSessionRow | undefined}
 */
export function getChatSession(db, id) {
	return /** @type {ChatSessionRow | undefined} */ (
		db.prepare("SELECT * FROM chat_session WHERE id = ?").get(id)
	);
}

/**
 * Switches a session between read-only and write mode (M11). Returns the
 * updated row, or undefined when the session does not exist.
 * @param {import("better-sqlite3").Database} db
 * @param {number} id
 * @param {"readonly" | "write"} mode
 * @returns {ChatSessionRow | undefined}
 */
export function setChatSessionMode(db, id, mode) {
	const info = db
		.prepare("UPDATE chat_session SET mode = @mode WHERE id = @id")
		.run({ mode, id });
	return info.changes === 0 ? undefined : getChatSession(db, id);
}

/**
 * Selects (or clears) the agent definition used by a chat session.
 * @param {import("better-sqlite3").Database} db
 * @param {number} id
 * @param {number | null} agentId
 * @returns {ChatSessionRow | undefined}
 */
export function setChatSessionAgent(db, id, agentId) {
	const info = db
		.prepare("UPDATE chat_session SET agent_id = @agent_id WHERE id = @id")
		.run({ agent_id: agentId, id });
	return info.changes === 0 ? undefined : getChatSession(db, id);
}

/**
 * Counts one approved send against the session's write budget. The
 * budget check itself lives in agent/guard.js — this only records.
 * @param {import("better-sqlite3").Database} db
 * @param {number} id
 * @returns {ChatSessionRow | undefined}
 */
export function bumpChatSessionWriteUsed(db, id) {
	db.prepare(
		"UPDATE chat_session SET write_used = write_used + 1 WHERE id = ?",
	).run(id);
	return getChatSession(db, id);
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {number} id
 * @returns {boolean} true when a row was deleted (messages cascade)
 */
export function deleteChatSession(db, id) {
	const info = db.prepare("DELETE FROM chat_session WHERE id = ?").run(id);
	return info.changes > 0;
}

/**
 * @typedef {Object} ChatMessageInput
 * @property {number} sessionId
 * @property {"user" | "assistant"} role
 * @property {string} content
 * @property {{ id: string, name: string, input: unknown, bytes: number }[]} [toolCalls]
 * @property {{ promptTokens: number, completionTokens: number }} [usage]
 * @property {number[]} [pinnedFlowIds]
 * @property {number} [tsMs]
 */

/**
 * @param {import("better-sqlite3").Database} db
 * @param {ChatMessageInput} message
 * @returns {ChatMessageRow}
 */
export function addChatMessage(db, message) {
	const row = {
		session_id: message.sessionId,
		ts_ms: message.tsMs ?? Date.now(),
		role: message.role,
		content: message.content,
		tool_calls:
			message.toolCalls === undefined
				? null
				: JSON.stringify(message.toolCalls),
		usage: message.usage === undefined ? null : JSON.stringify(message.usage),
		pinned_flow_ids:
			message.pinnedFlowIds === undefined
				? null
				: JSON.stringify(message.pinnedFlowIds),
	};
	const id = Number(
		db
			.prepare(
				`INSERT INTO chat_message (session_id, ts_ms, role, content, tool_calls, usage, pinned_flow_ids)
				 VALUES (@session_id, @ts_ms, @role, @content, @tool_calls, @usage, @pinned_flow_ids)`,
			)
			.run(row).lastInsertRowid,
	);
	return /** @type {ChatMessageRow} */ (
		db.prepare("SELECT * FROM chat_message WHERE id = ?").get(id)
	);
}

/**
 * Messages of one session in order. Tool-call JSON columns stay raw —
 * callers parse them when they need the values.
 * @param {import("better-sqlite3").Database} db
 * @param {number} sessionId
 * @returns {ChatMessageRow[]}
 */
export function getChatMessages(db, sessionId) {
	return /** @type {ChatMessageRow[]} */ (
		db
			.prepare(
				"SELECT * FROM chat_message WHERE session_id = ? ORDER BY id ASC",
			)
			.all(sessionId)
	);
}
