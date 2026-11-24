// Named agent definitions and their selection on chat sessions.

/**
 * @typedef {Object} AgentDefRow
 * @property {number} id
 * @property {string} name
 * @property {string} description
 * @property {string} system_prompt
 * @property {0 | 1} write_enabled
 * @property {number} max_rounds
 * @property {number} output_budget_bytes
 * @property {number} created_ms
 * @property {number} updated_ms
 */

/**
 * @typedef {Object} AgentDefInput
 * @property {string} name
 * @property {string} [description]
 * @property {string} systemPrompt
 * @property {boolean} [writeEnabled]
 * @property {number} [maxRounds]
 * @property {number} [outputBudgetBytes]
 */

/**
 * @param {import("better-sqlite3").Database} db
 * @param {number} [limit]
 * @returns {AgentDefRow[]}
 */
export function listAgentDefs(db, limit = 100) {
	return /** @type {AgentDefRow[]} */ (
		db
			.prepare("SELECT * FROM agent_def ORDER BY name COLLATE NOCASE LIMIT ?")
			.all(limit)
	);
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {number} id
 * @returns {AgentDefRow | undefined}
 */
export function getAgentDef(db, id) {
	return /** @type {AgentDefRow | undefined} */ (
		db.prepare("SELECT * FROM agent_def WHERE id = ?").get(id)
	);
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {AgentDefInput} agent
 * @param {number} [tsMs]
 * @returns {AgentDefRow}
 */
export function createAgentDef(db, agent, tsMs = Date.now()) {
	const info = db
		.prepare(
			`INSERT INTO agent_def (
				 name, description, system_prompt, write_enabled,
				 max_rounds, output_budget_bytes, created_ms, updated_ms
			 ) VALUES (
				 @name, @description, @system_prompt, @write_enabled,
				 @max_rounds, @output_budget_bytes, @created_ms, @updated_ms
			 )`,
		)
		.run({
			name: agent.name,
			description: agent.description ?? "",
			system_prompt: agent.systemPrompt,
			write_enabled: agent.writeEnabled === true ? 1 : 0,
			max_rounds: agent.maxRounds ?? 12,
			output_budget_bytes: agent.outputBudgetBytes ?? 16384,
			created_ms: tsMs,
			updated_ms: tsMs,
		});
	const id = Number(info.lastInsertRowid);
	return /** @type {AgentDefRow} */ (
		db.prepare("SELECT * FROM agent_def WHERE id = ?").get(id)
	);
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {number} id
 * @param {Partial<AgentDefInput>} patch
 * @returns {AgentDefRow | undefined}
 */
export function updateAgentDef(db, id, patch) {
	const current = getAgentDef(db, id);
	if (current === undefined) return undefined;
	const next = {
		name: patch.name ?? current.name,
		description: patch.description ?? current.description,
		system_prompt: patch.systemPrompt ?? current.system_prompt,
		write_enabled:
			patch.writeEnabled === undefined
				? current.write_enabled
				: patch.writeEnabled
					? 1
					: 0,
		max_rounds: patch.maxRounds ?? current.max_rounds,
		output_budget_bytes: patch.outputBudgetBytes ?? current.output_budget_bytes,
	};
	const info = db
		.prepare(
			`UPDATE agent_def SET
			   name = @name,
			   description = @description,
			   system_prompt = @system_prompt,
			   write_enabled = @write_enabled,
			   max_rounds = @max_rounds,
			   output_budget_bytes = @output_budget_bytes,
			   updated_ms = @updated_ms
			 WHERE id = @id`,
		)
		.run({ ...next, updated_ms: Date.now(), id });
	return info.changes === 0 ? undefined : getAgentDef(db, id);
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {number} id
 * @returns {boolean}
 */
export function deleteAgentDef(db, id) {
	const info = db.prepare("DELETE FROM agent_def WHERE id = ?").run(id);
	return info.changes > 0;
}
