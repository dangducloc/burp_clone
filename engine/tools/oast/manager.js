/**
 * The OAST manager (post-MVP backlog): tokens, callbacks, and the URL a
 * payload should carry.
 *
 * The listener never sends anything at a target. It hands out an unguessable
 * token, the user plants the URL in a payload (a parameter, a header, a file
 * name), and a callback proves the far side actually processed it — the one
 * thing an in-band response cannot show, because that response can be cached,
 * rewritten, or never sent at all.
 *
 * The base URL is `127.0.0.1` by default, because that is where the engine
 * listens. A target inside a docker lab reaches the host under its own name,
 * so `BC_OAST_BASE_URL` (or `--oast-base-url`) is the honest knob: nothing
 * here invents a public host the deployment does not have.
 */

import { randomBytes } from "node:crypto";
import { emitOastEvent } from "../../store/bus.js";
import {
	addOastInteraction,
	clearOastInteractions,
	createOastToken,
	getOastTokenByValue,
	listOastInteractions,
	listOastTokens,
} from "../../store/repo.js";

/** Bytes of a callback body that are stored; the rest is counted only. */
export const OAST_MAX_BODY_BYTES = 64 * 1024;

/** Header pairs stored per callback. */
export const OAST_MAX_HEADERS = 60;

/** A callback body longer than this is not even read into memory. */
export const OAST_MAX_READ_BYTES = 1024 * 1024;

/**
 * @typedef {Object} OastPayload
 * @property {number} id
 * @property {string} token
 * @property {string} url
 * @property {string} note
 * @property {string} label
 * @property {number | null} flow_id
 * @property {number} ts_ms
 */

/**
 * @typedef {Object} OastCallback
 * @property {string} token
 * @property {string} [remoteAddr]
 * @property {string} [method]
 * @property {string} [path]
 * @property {string} [hostHeader]
 * @property {unknown[]} [headers]
 * @property {Buffer | null} [body]
 * @property {number} [bodyLen]
 * @property {boolean} [truncated]
 */

export class OastManager {
	/**
	 * @param {object} opts
	 * @param {import("better-sqlite3").Database} opts.db
	 * @param {number} [opts.port] - the port the listener is on
	 * @param {string} [opts.host] - display host for generated URLs
	 * @param {string} [opts.baseUrl] - explicit base (wins over host/port)
	 */
	constructor(opts) {
		this.db = opts.db;
		this.port = opts.port ?? 8085;
		this.host = opts.host ?? "127.0.0.1";
		this.explicitBase = opts.baseUrl ?? null;
	}

	/** The prefix a payload URL carries, e.g. `http://127.0.0.1:8085`. */
	get baseUrl() {
		return this.explicitBase ?? `http://${this.host}:${this.port}`;
	}

	/**
	 * The port the listener actually bound (set once it is listening, so a
	 * `--oast-port 0` run still hands out working URLs).
	 * @param {number} port
	 */
	setPort(port) {
		this.port = port;
	}

	/**
	 * Generates a payload URL. The token is random and unique: 8 bytes of
	 * entropy, so two payloads never collide and a stray scanner cannot
	 * enumerate the table.
	 * @param {{ note?: string, label?: string, flowId?: number | null }} [opts]
	 * @returns {OastPayload}
	 */
	createPayload(opts = {}) {
		const token = `bc${randomBytes(8).toString("hex")}`;
		const id = createOastToken(this.db, {
			token,
			note: opts.note ?? "",
			label: opts.label ?? "",
			flowId: opts.flowId ?? null,
		});
		const row = getOastTokenByValue(this.db, token);
		return {
			id,
			token,
			url: `${this.baseUrl}/${token}`,
			note: row?.note ?? "",
			label: row?.label ?? "",
			flow_id: row?.flow_id ?? null,
			ts_ms: row?.ts_ms ?? Date.now(),
		};
	}

	/**
	 * @param {{ limit?: number, offset?: number }} [opts]
	 * @returns {OastPayload[]}
	 */
	listPayloads(opts = {}) {
		return listOastTokens(this.db, opts).map((row) => ({
			id: row.id,
			token: row.token,
			url: `${this.baseUrl}/${row.token}`,
			note: row.note,
			label: row.label,
			flow_id: row.flow_id,
			ts_ms: row.ts_ms,
		}));
	}

	/**
	 * The token row a callback resolves to, or null for an unknown token.
	 * @param {string} token
	 * @returns {import("../../store/repo.js").OastTokenRow | null}
	 */
	resolve(token) {
		return getOastTokenByValue(this.db, token) ?? null;
	}

	/**
	 * Records a callback and tells the bus. An unknown token is stored too
	 * (`token_id` NULL): an unexplained callback is still evidence.
	 * @param {OastCallback} callback
	 * @returns {{ id: number, tokenId: number | null }}
	 */
	record(callback) {
		const known = getOastTokenByValue(this.db, callback.token);
		const id = addOastInteraction(this.db, {
			token: callback.token,
			tokenId: known?.id ?? null,
			remoteAddr: callback.remoteAddr,
			method: callback.method,
			path: callback.path,
			hostHeader: callback.hostHeader,
			headers: callback.headers,
			body: callback.body ?? null,
			bodyLen: callback.bodyLen,
			truncated: callback.truncated,
		});
		emitOastEvent({
			token: callback.token,
			known: known !== null,
			interaction_id: id,
			method: callback.method ?? "",
			path: callback.path ?? "",
			remote_addr: callback.remoteAddr ?? "",
		});
		return { id, tokenId: known?.id ?? null };
	}

	/**
	 * @param {{ token?: string, tokenId?: number, limit?: number, offset?: number }} [opts]
	 * @returns {import("../../store/repo.js").OastInteractionRow[]}
	 */
	listInteractions(opts = {}) {
		return listOastInteractions(this.db, opts);
	}

	/** @returns {number} rows removed */
	clearInteractions() {
		return clearOastInteractions(this.db);
	}
}
