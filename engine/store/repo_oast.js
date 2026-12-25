// OAST tokens/interactions, DOM sink events and the URL→flow lookup.
// Split out of repo.js by table group so no file crosses the 400-line rule;
// re-exported from ../repo.js (the public path).

// row typedefs live in ../repo.js; alias them into this module's scope
/** @typedef {import("./repo.js").FlowRow} FlowRow */

/**
 * @typedef {Object} OastTokenRow
 * @property {number} id
 * @property {string} token
 * @property {number} ts_ms
 * @property {string} note
 * @property {number | null} flow_id
 * @property {string} label
 */

/**
 * @typedef {Object} OastInteractionRow
 * @property {number} id
 * @property {number | null} token_id
 * @property {string} token
 * @property {number} ts_ms
 * @property {string} remote_addr
 * @property {string} method
 * @property {string} path
 * @property {string} host_header
 * @property {string} headers
 * @property {Buffer | null} body
 * @property {number} body_len
 * @property {0 | 1} truncated
 */

/**
 * @param {import("better-sqlite3").Database} db
 * @param {{ token: string, note?: string, flowId?: number | null, label?: string, tsMs?: number }} input
 * @returns {number} the new token id
 */
export function createOastToken(db, input) {
	const info = db
		.prepare(
			`INSERT INTO oast_token (token, ts_ms, note, flow_id, label)
			 VALUES (@token, @tsMs, @note, @flowId, @label)`,
		)
		.run({
			token: input.token,
			tsMs: input.tsMs ?? Date.now(),
			note: input.note ?? "",
			flowId: input.flowId ?? null,
			label: input.label ?? "",
		});
	return Number(info.lastInsertRowid);
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {string} token
 * @returns {OastTokenRow | undefined}
 */
export function getOastTokenByValue(db, token) {
	return /** @type {OastTokenRow | undefined} */ (
		db.prepare("SELECT * FROM oast_token WHERE token = ?").get(token)
	);
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {number} id
 * @returns {OastTokenRow | undefined}
 */
export function getOastToken(db, id) {
	return /** @type {OastTokenRow | undefined} */ (
		db.prepare("SELECT * FROM oast_token WHERE id = ?").get(id)
	);
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {{ limit?: number, offset?: number }} [opts]
 * @returns {OastTokenRow[]}
 */
export function listOastTokens(db, opts = {}) {
	return /** @type {OastTokenRow[]} */ (
		db
			.prepare(
				"SELECT * FROM oast_token ORDER BY id DESC LIMIT @limit OFFSET @offset",
			)
			.all({ limit: opts.limit ?? 100, offset: opts.offset ?? 0 })
	);
}

/**
 * Records one callback. The row is written even when the token is unknown —
 * an unexplained callback is still evidence.
 * @param {import("better-sqlite3").Database} db
 * @param {object} interaction
 * @param {string} interaction.token
 * @param {number | null} [interaction.tokenId]
 * @param {string} [interaction.remoteAddr]
 * @param {string} [interaction.method]
 * @param {string} [interaction.path]
 * @param {string} [interaction.hostHeader]
 * @param {unknown[]} [interaction.headers]
 * @param {Buffer | null} [interaction.body]
 * @param {number} [interaction.bodyLen]
 * @param {boolean} [interaction.truncated]
 * @param {number} [interaction.tsMs]
 * @returns {number} the new interaction id
 */
export function addOastInteraction(db, interaction) {
	const info = db
		.prepare(
			`INSERT INTO oast_interaction (
				 token_id, token, ts_ms, remote_addr, method, path, host_header,
				 headers, body, body_len, truncated
			 ) VALUES (
				 @tokenId, @token, @tsMs, @remoteAddr, @method, @path, @hostHeader,
				 @headers, @body, @bodyLen, @truncated
			 )`,
		)
		.run({
			tokenId: interaction.tokenId ?? null,
			token: interaction.token,
			tsMs: interaction.tsMs ?? Date.now(),
			remoteAddr: interaction.remoteAddr ?? "",
			method: interaction.method ?? "",
			path: interaction.path ?? "",
			hostHeader: interaction.hostHeader ?? "",
			headers: JSON.stringify(interaction.headers ?? []),
			body: interaction.body ?? null,
			bodyLen: interaction.bodyLen ?? interaction.body?.length ?? 0,
			truncated: interaction.truncated === true ? 1 : 0,
		});
	return Number(info.lastInsertRowid);
}

/**
 * Callbacks, newest first; filtered by token when asked.
 * @param {import("better-sqlite3").Database} db
 * @param {{ tokenId?: number, token?: string, limit?: number, offset?: number }} [opts]
 * @returns {OastInteractionRow[]}
 */
export function listOastInteractions(db, opts = {}) {
	/** @type {string[]} */
	const where = [];
	if (opts.tokenId !== undefined) where.push("token_id = @tokenId");
	if (opts.token !== undefined) where.push("token = @token");
	const clause = where.length === 0 ? "" : `WHERE ${where.join(" AND ")}`;
	return /** @type {OastInteractionRow[]} */ (
		db
			.prepare(
				`SELECT * FROM oast_interaction ${clause}
				 ORDER BY id DESC LIMIT @limit OFFSET @offset`,
			)
			.all({
				tokenId: opts.tokenId ?? null,
				token: opts.token ?? null,
				limit: opts.limit ?? 100,
				offset: opts.offset ?? 0,
			})
	);
}

/**
 * @param {import("better-sqlite3").Database} db
 * @returns {number} rows removed
 */
export function clearOastInteractions(db) {
	return db.prepare("DELETE FROM oast_interaction").run().changes;
}

/**
 * @typedef {Object} DomSinkRow
 * @property {number} id
 * @property {number} ts_ms
 * @property {string} sink
 * @property {string} target
 * @property {string} page_url
 * @property {string} frame_url
 * @property {string} value
 * @property {number} value_len
 * @property {0 | 1} truncated
 * @property {number | null} flow_id
 */

/**
 * @typedef {Object} DomSinkInput
 * @property {string} sink
 * @property {string} [target]
 * @property {string} [pageUrl]
 * @property {string} [frameUrl]
 * @property {string} [value]
 * @property {number} [valueLen]
 * @property {boolean} [truncated]
 * @property {number | null} [flowId]
 * @property {number} [tsMs]
 */

/**
 * Records one DOM sink hit. The values come from a page, so the caller caps
 * what it stores; the true length travels next to it either way.
 * @param {import("better-sqlite3").Database} db
 * @param {DomSinkInput} event
 * @returns {number} the new row id
 */
export function addDomSinkEvent(db, event) {
	const info = db
		.prepare(
			`INSERT INTO dom_sink_event (
				 ts_ms, sink, target, page_url, frame_url, value, value_len,
				 truncated, flow_id
			 ) VALUES (
				 @tsMs, @sink, @target, @pageUrl, @frameUrl, @value, @valueLen,
				 @truncated, @flowId
			 )`,
		)
		.run({
			tsMs: event.tsMs ?? Date.now(),
			sink: event.sink,
			target: event.target ?? "",
			pageUrl: event.pageUrl ?? "",
			frameUrl: event.frameUrl ?? "",
			value: event.value ?? "",
			valueLen: event.valueLen ?? event.value?.length ?? 0,
			truncated: event.truncated === true ? 1 : 0,
			flowId: event.flowId ?? null,
		});
	return Number(info.lastInsertRowid);
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {{ limit?: number, offset?: number, flowId?: number }} [opts]
 * @returns {DomSinkRow[]}
 */
export function listDomSinkEvents(db, opts = {}) {
	const where = opts.flowId === undefined ? "" : "WHERE flow_id = @flowId";
	return /** @type {DomSinkRow[]} */ (
		db
			.prepare(
				`SELECT * FROM dom_sink_event ${where}
				 ORDER BY id DESC LIMIT @limit OFFSET @offset`,
			)
			.all({
				flowId: opts.flowId ?? null,
				limit: opts.limit ?? 100,
				offset: opts.offset ?? 0,
			})
	);
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {number} id
 * @returns {DomSinkRow | undefined}
 */
export function getDomSinkEvent(db, id) {
	return /** @type {DomSinkRow | undefined} */ (
		db.prepare("SELECT * FROM dom_sink_event WHERE id = ?").get(id)
	);
}

/**
 * The newest flow the proxy recorded for a URL — what "send this page to
 * Repeater" needs, because the page itself has no idea which flow it is.
 * An exact target match wins; a path match (any query string) is the fallback.
 * @param {import("better-sqlite3").Database} db
 * @param {string} url
 * @returns {FlowRow | undefined}
 */
export function findFlowForUrl(db, url) {
	/** @type {URL} */
	let parsed;
	try {
		parsed = new URL(url);
	} catch {
		return undefined;
	}
	const scheme = parsed.protocol === "https:" ? "https" : "http";
	const port = Number(
		parsed.port === "" ? (scheme === "https" ? 443 : 80) : parsed.port,
	);
	const target = `${parsed.pathname}${parsed.search}`;
	const exact = /** @type {FlowRow | undefined} */ (
		db
			.prepare(
				`SELECT * FROM flow
				 WHERE scheme = @scheme AND host = @host COLLATE NOCASE
				   AND port = @port AND target = @target
				 ORDER BY id DESC LIMIT 1`,
			)
			.get({ scheme, host: parsed.hostname, port, target })
	);
	if (exact !== undefined) return exact;
	return /** @type {FlowRow | undefined} */ (
		db
			.prepare(
				`SELECT * FROM flow
				 WHERE scheme = @scheme AND host = @host COLLATE NOCASE
				   AND port = @port AND (target = @path OR target LIKE @pathPrefix)
				 ORDER BY id DESC LIMIT 1`,
			)
			.get({
				scheme,
				host: parsed.hostname,
				port,
				path: parsed.pathname,
				pathPrefix: `${parsed.pathname}?%`,
			})
	);
}
