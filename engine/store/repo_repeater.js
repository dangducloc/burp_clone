// The Repeater POC queue: requests parked for the operator's Repeater
// (ADR-24). Split out of repo.js by table group so no file crosses the
// 400-line rule; re-exported from ../repo.js (the public path).

/**
 * @typedef {Object} RepeaterPocRow
 * @property {number} id
 * @property {number} ts_ms
 * @property {string} name
 * @property {string} scheme
 * @property {number | null} port
 * @property {string} host
 * @property {string} target
 * @property {string} method
 * @property {Buffer} req_head
 * @property {Buffer | null} req_body
 * @property {string | null} req_body_ref
 * @property {number} req_body_len
 * @property {number | null} flow_id
 * @property {string} notes
 * @property {number | null} claimed_at
 */

/**
 * @typedef {Object} RepeaterPocInput
 * @property {string} name
 * @property {string} scheme
 * @property {number | null} [port]
 * @property {string} host
 * @property {string} target
 * @property {string} method
 * @property {Buffer} reqHead
 * @property {import("./blobs.js").StoredBody} reqBody
 * @property {number | null} [flowId]
 * @property {string} [notes]
 * @property {number} [tsMs]
 */

/**
 * Parks one POC request. Nothing is sent here — the row is a hand-off.
 * @param {import("better-sqlite3").Database} db
 * @param {RepeaterPocInput} poc
 * @returns {number} the new repeater_poc id
 */
export function addRepeaterPoc(db, poc) {
	const info = db
		.prepare(
			`INSERT INTO repeater_poc (ts_ms, name, scheme, port, host, target, method, req_head, req_body, req_body_ref, req_body_len, flow_id, notes)
			 VALUES (@tsMs, @name, @scheme, @port, @host, @target, @method, @reqHead, @reqBody, @reqBodyRef, @reqBodyLen, @flowId, @notes)`,
		)
		.run({
			tsMs: poc.tsMs ?? Date.now(),
			name: poc.name,
			scheme: poc.scheme,
			port: poc.port ?? null,
			host: poc.host,
			target: poc.target,
			method: poc.method,
			reqHead: poc.reqHead,
			reqBody: poc.reqBody.inline,
			reqBodyRef: poc.reqBody.ref,
			reqBodyLen: poc.reqBody.len,
			flowId: poc.flowId ?? null,
			notes: poc.notes ?? "",
		});
	return Number(info.lastInsertRowid);
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {number} id
 * @returns {RepeaterPocRow | undefined}
 */
export function getRepeaterPoc(db, id) {
	return /** @type {RepeaterPocRow | undefined} */ (
		db.prepare("SELECT * FROM repeater_poc WHERE id = ?").get(id)
	);
}

/**
 * Lists parked POCs, newest first. `claimed` filters on the hand-off state:
 * null (default) = every row, false = still pending, true = already taken.
 * @param {import("better-sqlite3").Database} db
 * @param {{ limit?: number, claimed?: boolean | null }} [opts]
 * @returns {RepeaterPocRow[]}
 */
export function listRepeaterPocs(db, opts = {}) {
	const limit = opts.limit ?? 100;
	const claimed = opts.claimed ?? null;
	const where =
		claimed === null
			? ""
			: claimed
				? "WHERE claimed_at IS NOT NULL"
				: "WHERE claimed_at IS NULL";
	return /** @type {RepeaterPocRow[]} */ (
		db
			.prepare(`SELECT * FROM repeater_poc ${where} ORDER BY id DESC LIMIT ?`)
			.all(limit)
	);
}

/**
 * Takes the pending POCs and marks them handed off, in one transaction — two
 * UI tabs must not import the same POC twice.
 * @param {import("better-sqlite3").Database} db
 * @param {{ limit?: number }} [opts]
 * @returns {RepeaterPocRow[]}
 */
export function claimRepeaterPocs(db, opts = {}) {
	const limit = opts.limit ?? 20;
	return db.transaction(() => {
		const rows = /** @type {RepeaterPocRow[]} */ (
			db
				.prepare(
					"SELECT * FROM repeater_poc WHERE claimed_at IS NULL ORDER BY id ASC LIMIT ?",
				)
				.all(limit)
		);
		if (rows.length === 0) return rows;
		const mark = db.prepare(
			"UPDATE repeater_poc SET claimed_at = ? WHERE id = ? AND claimed_at IS NULL",
		);
		const now = Date.now();
		for (const row of rows) mark.run(now, row.id);
		return rows.map((row) => ({ ...row, claimed_at: now }));
	})();
}

/**
 * Resolves a POC's body bytes: inline when small, from the blob store when
 * the body was large.
 * @param {import("better-sqlite3").Database} db
 * @param {import("./blobs.js").BlobStore | null} blobStore
 * @param {number} id
 * @returns {Buffer | null}
 */
export function getRepeaterPocBody(db, blobStore, id) {
	const row = getRepeaterPoc(db, id);
	if (row === undefined) return null;
	if (row.req_body !== null) return row.req_body;
	if (row.req_body_ref === null) return null;
	return blobStore === null ? null : blobStore.read(row.req_body_ref);
}
