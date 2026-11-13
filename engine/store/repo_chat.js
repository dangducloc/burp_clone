// Chat sessions/messages and multi-step agent tasks (M8/M11/ADR-20).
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
 * @param {{ title?: string, tsMs?: number }} [opts]
 * @returns {ChatSessionRow}
 */
export function createChatSession(db, opts = {}) {
	const row = {
		id: 0,
		created_ms: opts.tsMs ?? Date.now(),
		title: opts.title ?? "",
		mode: /** @type {"readonly"} */ ("readonly"),
		write_used: 0,
		write_limit: 20,
	};
	row.id = Number(
		db
			.prepare(
				"INSERT INTO chat_session (created_ms, title) VALUES (@created_ms, @title)",
			)
			.run(row).lastInsertRowid,
	);
	return row;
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
	if (info.changes === 0) return undefined;
	return getChatSession(db, id);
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
		id: 0,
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
	row.id = Number(
		db
			.prepare(
				`INSERT INTO chat_message (session_id, ts_ms, role, content, tool_calls, usage, pinned_flow_ids)
				 VALUES (@session_id, @ts_ms, @role, @content, @tool_calls, @usage, @pinned_flow_ids)`,
			)
			.run(row).lastInsertRowid,
	);
	return /** @type {ChatMessageRow} */ (
		db.prepare("SELECT * FROM chat_message WHERE id = ?").get(row.id)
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

/**
 * @typedef {Object} AgentTaskRow
 * @property {number} id
 * @property {string} goal
 * @property {"pending" | "running" | "done" | "error" | "cancelled"} status
 * @property {number} steps_used
 * @property {number} step_limit
 * @property {string | null} result
 * @property {string | null} error
 * @property {string | null} usage - JSON: prompt/completion tokens, rounds
 * @property {number} created_ms
 * @property {number | null} finished_ms
 */

/**
 * @param {import("better-sqlite3").Database} db
 * @param {{ goal: string, stepLimit?: number, tsMs?: number }} task
 * @returns {AgentTaskRow}
 */
export function createAgentTask(db, task) {
	const info = db
		.prepare(
			`INSERT INTO agent_task (goal, status, steps_used, step_limit, created_ms)
			 VALUES (?, 'pending', 0, ?, ?)`,
		)
		.run(task.goal, task.stepLimit ?? 25, task.tsMs ?? Date.now());
	const id = Number(info.lastInsertRowid);
	return /** @type {AgentTaskRow} */ (
		db.prepare("SELECT * FROM agent_task WHERE id = ?").get(id)
	);
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {number} id
 * @returns {AgentTaskRow | undefined}
 */
export function getAgentTask(db, id) {
	return /** @type {AgentTaskRow | undefined} */ (
		db.prepare("SELECT * FROM agent_task WHERE id = ?").get(id)
	);
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {number} [limit]
 * @returns {AgentTaskRow[]}
 */
export function listAgentTasks(db, limit = 100) {
	return /** @type {AgentTaskRow[]} */ (
		db.prepare("SELECT * FROM agent_task ORDER BY id DESC LIMIT ?").all(limit)
	);
}

/**
 * Lifecycle transition guarded by the current status — two callers (the run
 * loop finishing, the user cancelling) must not race past each other.
 * @param {import("better-sqlite3").Database} db
 * @param {number} id
 * @param {"running" | "done" | "error" | "cancelled"} status
 * @param {{ error?: string, result?: string, usage?: { promptTokens: number, completionTokens: number, rounds: number }, finishedMs?: number }} [patch]
 * @returns {boolean} true when the transition applied
 */
export function setAgentTaskStatus(db, id, status, patch = {}) {
	const info = db
		.prepare(
			`UPDATE agent_task SET
			   status = @status,
			   error = COALESCE(@error, error),
			   result = COALESCE(@result, result),
			   usage = COALESCE(@usage, usage),
			   finished_ms = COALESCE(@finishedMs, finished_ms)
			 WHERE id = @id AND status IN ('pending', 'running')`,
		)
		.run({
			id,
			status,
			error: patch.error ?? null,
			result: patch.result ?? null,
			usage: patch.usage === undefined ? null : JSON.stringify(patch.usage),
			finishedMs: patch.finishedMs ?? null,
		});
	return info.changes > 0;
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {number} id
 * @param {number} stepsUsed
 * @returns {boolean}
 */
export function setAgentTaskProgress(db, id, stepsUsed) {
	const info = db
		.prepare("UPDATE agent_task SET steps_used = ? WHERE id = ?")
		.run(stepsUsed, id);
	return info.changes > 0;
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {number} id
 * @returns {boolean} true when a row was deleted (steps cascade)
 */
export function deleteAgentTask(db, id) {
	const info = db.prepare("DELETE FROM agent_task WHERE id = ?").run(id);
	return info.changes > 0;
}

/**
 * @typedef {Object} AgentStepRow
 * @property {number} id
 * @property {number} task_id
 * @property {number} idx
 * @property {"tool-call" | "tool-result" | "report"} kind
 * @property {string | null} name
 * @property {string} content
 * @property {number} ts_ms
 */

/**
 * Appends one journal entry. Like `addWsMessage`, a step whose task was
 * deleted while the run was in flight is dropped instead of failing the run.
 * @param {import("better-sqlite3").Database} db
 * @param {{ taskId: number, idx: number, kind: "tool-call" | "tool-result" | "report", name?: string, content: string, tsMs?: number }} step
 * @returns {number} the new agent_step id, or 0 when the task is gone
 */
export function addAgentStep(db, step) {
	try {
		const info = db
			.prepare(
				`INSERT INTO agent_step (task_id, idx, kind, name, content, ts_ms)
				 VALUES (@taskId, @idx, @kind, @name, @content, @tsMs)`,
			)
			.run({
				taskId: step.taskId,
				idx: step.idx,
				kind: step.kind,
				name: step.name ?? null,
				content: step.content,
				tsMs: step.tsMs ?? Date.now(),
			});
		return Number(info.lastInsertRowid);
	} catch (error) {
		if (
			/** @type {{ code?: string }} */ (error).code !==
			"SQLITE_CONSTRAINT_FOREIGNKEY"
		) {
			throw error;
		}
		return 0;
	}
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {number} taskId
 * @returns {AgentStepRow[]}
 */
export function listAgentSteps(db, taskId) {
	return /** @type {AgentStepRow[]} */ (
		db
			.prepare(
				"SELECT * FROM agent_step WHERE task_id = ? ORDER BY idx ASC, id ASC",
			)
			.all(taskId)
	);
}
