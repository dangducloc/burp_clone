/**
 * The Macro manager (M10).
 *
 * A macro is a stored request plus extraction rules. Running it sends the
 * request through the shared sender — so the ADR-9 tier-2 scope block
 * applies to the macro's own target — and captures tokens from the response.
 * Those tokens are substituted into other requests through `{{name}}`
 * placeholders *before* the request reaches the sender, so the scope block
 * still applies to the final target.
 *
 * The manager never logs token values: a captured CSRF token or session
 * cookie is a credential. The audit trail records the token names only.
 */

import { sendRaw } from "../../pipeline/sender.js";
import {
	addAuditEntry,
	createMacro,
	deleteMacro,
	getMacro,
	listMacros,
	updateMacro,
} from "../../store/repo.js";
import {
	extractTokens,
	isValidExtractionPattern,
	substituteTokens,
	TOKEN_NAME_PATTERN,
} from "./extract.js";

/**
 * @typedef {Object} MacroSpec
 * @property {string} name
 * @property {Buffer} raw - the macro request bytes
 * @property {import("./extract.js").ExtractionRule[]} [extractions]
 * @property {string} [notes]
 */

/**
 * Thrown when a macro cannot be created, changed, or run.
 */
export class MacroError extends Error {
	/**
	 * @param {string} message
	 * @param {string} [code]
	 */
	constructor(message, code = "invalid-macro") {
		super(message);
		this.name = "MacroError";
		this.code = code;
	}
}

/**
 * Parses the stored extraction rules, tolerating a corrupted row.
 * @param {string} json
 * @returns {import("./extract.js").ExtractionRule[]}
 */
function parseExtractions(json) {
	try {
		const parsed = JSON.parse(json);
		if (!Array.isArray(parsed)) return [];
		return parsed.filter(
			(rule) =>
				typeof rule?.name === "string" && typeof rule?.pattern === "string",
		);
	} catch {
		return [];
	}
}

/**
 * Parses the stored token map, tolerating a corrupted row.
 * @param {string} json
 * @returns {Record<string, string>}
 */
function parseTokens(json) {
	try {
		const parsed = JSON.parse(json);
		if (parsed === null || typeof parsed !== "object") return {};
		return parsed;
	} catch {
		return {};
	}
}

/**
 * Validates the extraction rules: a valid token name and a compiling RE2
 * pattern.
 * @param {import("./extract.js").ExtractionRule[]} extractions
 * @returns {import("./extract.js").ExtractionRule[]}
 */
function normalizeExtractions(extractions) {
	const seen = new Set();
	/** @type {import("./extract.js").ExtractionRule[]} */
	const out = [];
	for (const rule of extractions ?? []) {
		if (!TOKEN_NAME_PATTERN.test(rule.name)) {
			throw new MacroError(
				`invalid token name "${rule.name}" — use letters, digits, _ - .`,
				"invalid-extraction",
			);
		}
		if (seen.has(rule.name)) {
			throw new MacroError(
				`duplicate token name "${rule.name}"`,
				"invalid-extraction",
			);
		}
		if (!isValidExtractionPattern(rule.pattern)) {
			throw new MacroError(
				`extraction "${rule.name}" is not a valid RE2 pattern`,
				"invalid-extraction",
			);
		}
		seen.add(rule.name);
		out.push({ name: rule.name, pattern: rule.pattern });
	}
	return out;
}

/**
 * Shapes a macro row for the API: the JSON columns become real objects.
 * @param {import("../../store/repo.js").MacroRow} row
 * @returns {{
 *   id: number, ts_ms: number, name: string, request_b64: string,
 *   extractions: import("./extract.js").ExtractionRule[],
 *   tokens: Record<string, string>,
 *   last_run_ms: number | null, last_status: number | null,
 *   last_error: string | null, notes: string,
 * }}
 */
export function serializeMacro(row) {
	return {
		id: row.id,
		ts_ms: row.ts_ms,
		name: row.name,
		request_b64: row.request_b64,
		extractions: parseExtractions(row.extractions),
		tokens: parseTokens(row.tokens),
		last_run_ms: row.last_run_ms,
		last_status: row.last_status,
		last_error: row.last_error,
		notes: row.notes,
	};
}

/**
 * Owns the macros of one engine process.
 */
export class MacroManager {
	/**
	 * @param {object} opts
	 * @param {import("better-sqlite3").Database} opts.db
	 * @param {import("../../store/blobs.js").BlobStore | null} [opts.blobStore]
	 * @param {import("../../pipeline/hooks.js").HookRegistry} [opts.hooks]
	 */
	constructor(opts) {
		this.db = opts.db;
		this.blobStore = opts.blobStore ?? null;
		this.hooks = opts.hooks ?? null;
	}

	/**
	 * @returns {import("../../store/repo.js").MacroRow[]}
	 */
	list() {
		return listMacros(this.db);
	}

	/**
	 * @param {number} id
	 * @returns {import("../../store/repo.js").MacroRow | undefined}
	 */
	get(id) {
		return getMacro(this.db, id);
	}

	/**
	 * Creates a macro.
	 * @param {MacroSpec} spec
	 * @returns {number} the new macro id
	 */
	create(spec) {
		if (spec.name.trim() === "") {
			throw new MacroError("macro name must not be empty", "invalid-macro");
		}
		const extractions = normalizeExtractions(spec.extractions ?? []);
		const id = createMacro(this.db, {
			name: spec.name,
			requestB64: spec.raw.toString("base64"),
			extractions,
			notes: spec.notes ?? "",
		});
		addAuditEntry(this.db, {
			actor: "user",
			action: "macro-create",
			params: JSON.stringify({ macroId: id, name: spec.name }),
			resultSummary: `macro #${id} created`,
		});
		return id;
	}

	/**
	 * Updates a macro. The token map is dropped: the old tokens belong to
	 * the old request and must not be reused after the rules changed.
	 * @param {number} id
	 * @param {{
	 *   name?: string,
	 *   raw?: Buffer,
	 *   extractions?: import("./extract.js").ExtractionRule[],
	 *   notes?: string,
	 * }} patch
	 * @returns {import("../../store/repo.js").MacroRow | undefined}
	 */
	update(id, patch) {
		if (getMacro(this.db, id) === undefined) return undefined;
		/** @type {Record<string, unknown>} */
		const update = {};
		if (patch.name !== undefined) {
			if (patch.name.trim() === "") {
				throw new MacroError("macro name must not be empty", "invalid-macro");
			}
			update.name = patch.name;
		}
		if (patch.raw !== undefined)
			update.requestB64 = patch.raw.toString("base64");
		if (patch.extractions !== undefined) {
			update.extractions = normalizeExtractions(patch.extractions);
		}
		if (patch.notes !== undefined) update.notes = patch.notes;
		if (patch.raw !== undefined || patch.extractions !== undefined) {
			update.tokens = {};
		}
		updateMacro(this.db, id, update);
		return getMacro(this.db, id);
	}

	/**
	 * @param {number} id
	 * @returns {boolean} true when a macro was deleted
	 */
	remove(id) {
		const ok = deleteMacro(this.db, id);
		if (ok) {
			addAuditEntry(this.db, {
				actor: "user",
				action: "macro-delete",
				params: JSON.stringify({ macroId: id }),
				resultSummary: `macro #${id} deleted`,
			});
		}
		return ok;
	}

	/**
	 * Runs a macro: sends its request and captures the tokens.
	 * @param {number} id
	 * @param {{ followRedirects?: boolean, timeoutMs?: number,
	 *   scheme?: "http" | "https", port?: number }} [opts]
	 * @returns {Promise<{
	 *   macro: import("../../store/repo.js").MacroRow,
	 *   tokens: Record<string, string>,
	 *   missing: string[],
	 *   flowId: number,
	 *   status: number | null,
	 * }>}
	 */
	async run(id, opts = {}) {
		const macro = getMacro(this.db, id);
		if (macro === undefined) {
			throw new MacroError(`macro #${id} not found`, "not-found");
		}
		const raw = Buffer.from(macro.request_b64, "base64");
		const extractions = parseExtractions(macro.extractions);
		try {
			const result = await sendRaw({
				db: this.db,
				blobStore: this.blobStore,
				raw,
				source: "macro",
				followRedirects: opts.followRedirects ?? false,
				// Stage 0.2: an origin-form macro request needs an explicit
				// target scheme — the caller (operator/Intruder job) states it
				...(opts.scheme !== undefined ? { scheme: opts.scheme } : {}),
				...(opts.port !== undefined ? { port: opts.port } : {}),
				timeoutMs: opts.timeoutMs,
				...(this.hooks !== null ? { hooks: this.hooks } : {}),
			});
			const { tokens, missing } = extractTokens(extractions, result.resRaw);
			updateMacro(this.db, id, {
				tokens,
				lastRunMs: Date.now(),
				lastStatus: result.status,
				lastError: null,
			});
			addAuditEntry(this.db, {
				actor: "user",
				action: "macro-run",
				params: JSON.stringify({
					macroId: id,
					flowId: result.flowId,
					status: result.status,
					// names only — a captured token is a credential
					tokens: Object.keys(tokens),
					missing,
				}),
				resultSummary: `macro #${id} ran, ${Object.keys(tokens).length} token(s)`,
				flowId: result.flowId,
			});
			return {
				macro: /** @type {import("../../store/repo.js").MacroRow} */ (
					getMacro(this.db, id)
				),
				tokens,
				missing,
				flowId: result.flowId,
				status: result.status,
			};
		} catch (err) {
			updateMacro(this.db, id, {
				lastRunMs: Date.now(),
				lastStatus: null,
				lastError: err instanceof Error ? err.message : String(err),
			});
			throw err;
		}
	}

	/**
	 * Runs the given macros in order and substitutes their tokens into a
	 * request.
	 *
	 * The substitution happens here, before the request reaches the sender —
	 * the scope block therefore still applies to the final target.
	 * @param {object} opts
	 * @param {Buffer} opts.raw - the request that may carry `{{token}}`
	 * @param {number[]} [opts.macroIds]
	 * @param {boolean} [opts.followRedirects]
	 * @param {"http" | "https"} [opts.scheme] - explicit target scheme for the
	 *   macro requests (Stage 0.2); origin-form macro bytes refuse without it
	 * @param {number} [opts.port]
	 * @returns {Promise<{
	 *   raw: Buffer,
	 *   tokens: Record<string, string>,
	 *   missing: string[],
	 *   used: string[],
	 *   runs: Array<{ macro_id: number, flow_id: number, status: number | null, tokens: Record<string, string>, missing: string[] }>,
	 * }>}
	 */
	async resolve(opts) {
		/** @type {Record<string, string>} */
		const tokens = {};
		/** @type {Array<{ macro_id: number, flow_id: number, status: number | null, tokens: Record<string, string>, missing: string[] }>} */
		const runs = [];
		for (const id of opts.macroIds ?? []) {
			const run = await this.run(id, {
				followRedirects: opts.followRedirects ?? false,
				...(opts.scheme !== undefined ? { scheme: opts.scheme } : {}),
				...(opts.port !== undefined ? { port: opts.port } : {}),
			});
			runs.push({
				macro_id: id,
				flow_id: run.flowId,
				status: run.status,
				tokens: run.tokens,
				missing: run.missing,
			});
			Object.assign(tokens, run.tokens);
		}
		const { raw, missing, used } = substituteTokens(opts.raw, tokens);
		return { raw, tokens, missing, used, runs };
	}
}
