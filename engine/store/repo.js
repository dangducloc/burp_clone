import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { chainAuditLog } from "./audit_chain.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = join(__dirname, "migrations");

/**
 * @typedef {Object} FlowRow
 * @property {number} id
 * @property {number} ts_ms
 * @property {number | null} duration_ms
 * @property {string} source
 * @property {"pending" | "complete" | "aborted" | "error"} state
 * @property {string | null} error
 * @property {string | null} cause - typed failure cause (Stage 0.4, I-16)
 * @property {"raw" | "reconstructed"} fidelity
 * @property {0 | 1} in_scope
 * @property {string} scheme
 * @property {string} host
 * @property {number} port
 * @property {string} method
 * @property {string} target
 * @property {string | null} http_version
 * @property {number | null} status
 * @property {string | null} req_content_type
 * @property {string | null} res_content_type
 * @property {Buffer} req_head
 * @property {Buffer | null} req_body
 * @property {string | null} req_body_ref
 * @property {number} req_body_len
 * @property {number | null} req_body_seen
 * @property {0 | 1} req_body_truncated
 * @property {Buffer | null} res_head
 * @property {Buffer | null} res_body
 * @property {string | null} res_body_ref
 * @property {number} res_body_len
 * @property {number | null} res_body_seen
 * @property {0 | 1} res_body_truncated
 * @property {string | null} tls_info
 * @property {string} tags
 * @property {string} notes
 * @property {number | null} parent_flow_id
 * @property {string | null} exchange_id
 */

/**
 * @typedef {Object} FlowInput
 * @property {string} source
 * @property {string} scheme
 * @property {string} host
 * @property {number} port
 * @property {string} method
 * @property {string} target - path + query as sent
 * @property {Buffer} reqHead - request/status line + headers + final blank line
 * @property {import("./blobs.js").StoredBody | null} [reqBody] - stored request body form
 * @property {string | null} [httpVersion]
 * @property {string | null} [tlsInfo] - JSON string: protocol, cipher, alpn, sni
 * @property {number} [tsMs] - epoch ms, defaults to now
 * @property {boolean} [inScope]
 * @property {"raw" | "reconstructed"} [fidelity]
 * @property {number | null} [parentFlowId]
 * @property {string} [exchangeId] - stable per-exchange id for hook payloads
 */

/**
 * @typedef {Object} FlowFinish
 * @property {"complete" | "aborted" | "error"} [state] - defaults to "complete"
 * @property {string | null} [error]
 * @property {import("../pipeline/failure_cause.js").FailureCause | null} [cause]
 *   typed failure cause; null for completed/aborted exchanges
 * @property {number | null} [status]
 * @property {number | null} [durationMs]
 * @property {Buffer | null} [resHead] - response head bytes, stored once at finish
 * @property {import("./blobs.js").StoredBody | null} [resBody] - stored response body form
 * @property {string | null} [reqContentType] - Content-Type of the request body
 * @property {string | null} [resContentType] - Content-Type of the response body
 * @property {"raw" | "reconstructed" | null} [fidelity] - set when Match &
 *   Replace re-framed the wire bytes so they diverge from the stored raw
 *   record; null keeps the value already on the row
 */

/**
 * @typedef {Object} FlowText
 * @property {string} host
 * @property {string} target
 * @property {string | null} [reqHeaders]
 * @property {string | null} [resHeaders]
 * @property {string | null} [reqBody]
 * @property {string | null} [resBody]
 */

/**
 * @typedef {Object} AuditRow
 * @property {number} id
 * @property {number} ts_ms
 * @property {"user" | "agent" | "system"} actor
 * @property {string} action
 * @property {string} params
 * @property {string} result_summary
 * @property {string | null} approved_by
 * @property {string | null} confirmed_hash
 * @property {number | null} flow_id
 * @property {number | null} seq - chain position (Stage 1.3; null only on a
 *   legacy row before the one-time backfill runs at open)
 * @property {string | null} prev_hash
 * @property {string | null} entry_hash
 */

/**
 * @typedef {Object} ConnEventRow
 * @property {number} id
 * @property {number} ts_ms
 * @property {string} host
 * @property {number | null} port
 * @property {string} kind
 * @property {string | null} detail
 * @property {number | null} flow_id
 * @property {string | null} cause - typed failure cause (Stage 0.4)
 */

/**
 * @typedef {Object} ScopeRuleRow
 * @property {number} id
 * @property {"include" | "exclude"} kind
 * @property {string} host_regex
 * @property {string | null} path_regex
 * @property {0 | 1} enabled
 * @property {string} note
 */

/**
 * Applies pending migrations from `dir` (files named `NNN_name.sql`), each in
 * one transaction, bumping `user_version` along the way. A database created
 * by an older schema format fails loudly here by design.
 * @param {import("better-sqlite3").Database} db
 * @param {string} [dir]
 */
export function applyMigrations(db, dir = MIGRATIONS_DIR) {
	const applied = db.pragma("user_version", { simple: true });
	const appliedVersion = typeof applied === "number" ? applied : 0;
	const files = readdirSync(dir)
		.filter((f) => /^\d{3}_.+\.sql$/.test(f))
		.sort();
	let previousFile = 0;
	for (const file of files) {
		const version = Number(file.slice(0, 3));
		if (version <= previousFile) {
			throw new Error(`migration versions must increase: ${file}`);
		}
		previousFile = version;
		if (version <= appliedVersion) continue;
		const sql = readFileSync(join(dir, file), "utf8");
		db.transaction(() => {
			db.exec(sql);
			db.pragma(`user_version = ${version}`);
		})();
	}
}

/**
 * Opens (and creates) the project database, sets the per-connection pragmas
 * and applies pending migrations. One database file = one project.
 * @param {string} dbPath - file path or ":memory:"
 * @param {string} [dir] - migrations directory (tests replay a partial set
 *   to build an older schema on purpose)
 * @returns {import("better-sqlite3").Database}
 */
export function openDb(dbPath, dir = MIGRATIONS_DIR) {
	const db = new Database(dbPath);
	db.pragma("journal_mode = WAL");
	db.pragma("foreign_keys = ON");
	db.pragma("busy_timeout = 5000");
	// Durability: the captured HTTP history is the tool's primary asset, so
	// commits are synced. A WAL database defaults to synchronous=NORMAL,
	// which can lose the last transactions when the machine loses power.
	// The batched writer pays one fsync per transaction (100 ops), not per
	// row.
	db.pragma("synchronous = FULL");
	// Keep the write-ahead log bounded: after a checkpoint the WAL file is
	// truncated back to this size instead of keeping its high-water mark.
	db.pragma("journal_size_limit = 16777216");
	try {
		applyMigrations(db, dir);
	} catch (err) {
		// Two processes opening a fresh database at the same time race on the
		// migration (the loser sees "table project already exists"). If the
		// winner finished in the meantime, the schema is there and the error
		// is harmless.
		const version = db.pragma("user_version", { simple: true });
		const latest = latestMigrationVersion(dir);
		if (typeof version !== "number" || version < latest) throw err;
	}
	// Stage 1.3: a log written before the hash chain existed is chained once,
	// here, in one transaction (idempotent — a chained log is a no-op)
	chainAuditLog(db);
	return db;
}

/**
 * Highest migration version present in a migrations directory.
 * @param {string} [dir]
 * @returns {number}
 */
function latestMigrationVersion(dir = MIGRATIONS_DIR) {
	const files = readdirSync(dir).filter((f) => /^\d{3}_.+\.sql$/.test(f));
	if (files.length === 0) return 0;
	return Number(files.sort().at(-1)?.slice(0, 3) ?? 0);
}

export * from "../cases/repo.js";
export * from "./audit_anchor.js";
export * from "./audit_chain.js";
export * from "./repo_events.js";
export * from "./repo_flow_summary.js";
export * from "./repo_flows.js";
export * from "./repo_intruder.js";
export * from "./repo_macro.js";
export * from "./repo_oast.js";
export * from "./repo_passive.js";
export * from "./repo_repeater.js";
export * from "./repo_rules.js";
