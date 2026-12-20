// Named role profiles (Phase 3 Stage 1.7).
//
// A role is a named set of credential headers the operator configures once
// (`bc roles set <name>` / REST). The SENDER path is the sole consumer:
// `run_authz_matrix` resolves a role NAME to its headers here and injects
// them into the wire bytes at send time. Outputs, plans, evidence, snapshots,
// logs and audit carry the role NAME (+ non-reversible fingerprint) only —
// never the values.
//
// Protection posture (stated honestly): values are encrypted at rest with a
// local runtime key (data/roles/key, generated on first use, mode 0600).
// That is LOCAL PROTECTION ONLY — it keeps values out of snapshots, exports,
// logs and accidental exposure, and the HMAC fingerprint is non-reversible
// without the key. It is NOT a boundary against a same-user shell attacker
// (Posture B): such an attacker can read the key file. The plan's secret
// boundary (Stage 1.2) and threat model (Stage 1.1) carry the full picture.
import {
	createCipheriv,
	createDecipheriv,
	createHmac,
	randomBytes,
} from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/** Where the local role key lives (git-ignored with data/). */
const ROLE_KEY_RELPATH = join("data", "roles", "key");

/**
 * The key location: `BC_ROLE_KEY_PATH` when set (operators with a separate
 * key volume; tests with an isolated temp dir), else data/roles/key.
 * @returns {string}
 */
export function roleKeyPath() {
	const override = process.env.BC_ROLE_KEY_PATH;
	return resolve(
		override === undefined || override === "" ? ROLE_KEY_RELPATH : override,
	);
}

/**
 * @typedef {Object} RoleProfileRow
 * @property {string} name
 * @property {number} header_count
 * @property {number} created_ms
 * @property {number} updated_ms
 */

/**
 * @typedef {Object} RoleMeta
 * @property {string} name
 * @property {string} fingerprint - HMAC under the local key; not reversible
 *   from it, and not the value's hash
 * @property {number} header_count
 * @property {number} created_ms
 * @property {number} updated_ms
 */

/**
 * @typedef {"unknown-role" | "role-not-configured" | "role-name-invalid" | "role-headers-invalid" | "role-key-unavailable"} RoleErrorCode
 */

/** Typed role-store failure: the CLI/REST/MCP surface maps `code`. */
export class RoleError extends Error {
	/** @type {RoleErrorCode} */
	code;
	/**
	 * @param {RoleErrorCode} code
	 * @param {string} message
	 */
	constructor(code, message) {
		// the code leads the message: CLI/REST surface it verbatim
		super(`${code}: ${message}`);
		this.name = "RoleError";
		this.code = code;
	}
}

/**
 * The local role key: read, or generated on first use (32 random bytes,
 * hex, mode 0600 — same hygiene as the CA). Unreadable/unwritable locations
 * fail loudly: silently running unencrypted is never an option.
 * @returns {Buffer}
 */
export function loadRoleKey() {
	const path = roleKeyPath();
	try {
		if (existsSync(path)) {
			const hex = readFileSync(path, "utf8").trim();
			if (/^[0-9a-f]{64}$/i.test(hex)) return Buffer.from(hex, "hex");
			throw new Error("role key file is not 64 hex chars");
		}
		mkdirSync(dirname(path), { recursive: true });
		const key = randomBytes(32);
		writeFileSync(path, key.toString("hex"), { encoding: "utf8", mode: 0o600 });
		return key;
	} catch (err) {
		throw new RoleError(
			"role-key-unavailable",
			`local role key unavailable: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
}

/**
 * The canonical form a value is hashed/encrypted over: header names
 * lowercased, sorted, JSON. Two configurations with the same headers in a
 * different order are the SAME role value (same fingerprint).
 * @param {Record<string, string>} headers
 * @returns {string}
 */
export function canonicalRoleHeaders(headers) {
	/** @type {Record<string, string>} */
	const sorted = {};
	for (const name of Object.keys(headers).sort()) {
		sorted[name.toLowerCase()] = headers[name];
	}
	return JSON.stringify(sorted);
}

/**
 * The non-reversible fingerprint: HMAC-SHA256 under the local key. NOT
 * sha256(value) — without the key it cannot be recomputed or checked
 * against guesses.
 * @param {Record<string, string>} headers
 * @returns {string}
 */
export function roleFingerprint(headers) {
	const key = loadRoleKey();
	return createHmac("sha256", key)
		.update(canonicalRoleHeaders(headers), "utf8")
		.digest("hex");
}

/**
 * AES-256-GCM: base64(iv | tag | ciphertext). Random IV per write. The
 * payload keeps the operator's header casing (the wire bytes should read as
 * configured); the FINGERPRINT is what canonicalizes (order/case-insensitive).
 * @param {Record<string, string>} headers
 * @returns {string}
 */
export function encryptRoleHeaders(headers) {
	const key = loadRoleKey();
	const iv = randomBytes(12);
	const cipher = createCipheriv("aes-256-gcm", key, iv);
	const ciphertext = Buffer.concat([
		cipher.update(JSON.stringify(headers), "utf8"),
		cipher.final(),
	]);
	const tag = cipher.getAuthTag();
	return Buffer.concat([iv, tag, ciphertext]).toString("base64");
}

/**
 * @param {string} cipherBase64
 * @returns {Record<string, string>}
 */
export function decryptRoleHeaders(cipherBase64) {
	const key = loadRoleKey();
	const blob = Buffer.from(cipherBase64, "base64");
	if (blob.length < 12 + 16) {
		throw new RoleError("role-not-configured", "role cipher is malformed");
	}
	const iv = blob.subarray(0, 12);
	const tag = blob.subarray(12, 28);
	const ciphertext = blob.subarray(28);
	const decipher = createDecipheriv("aes-256-gcm", key, iv);
	decipher.setAuthTag(tag);
	let plain;
	try {
		plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
	} catch {
		throw new RoleError(
			"role-not-configured",
			"role cipher cannot be decrypted with the local key (key rotated? re-configure the role)",
		);
	}
	/** @type {Record<string, string>} */
	const headers = {};
	for (const [name, value] of Object.entries(
		JSON.parse(plain.toString("utf8")),
	)) {
		headers[name] = String(value);
	}
	return headers;
}

/** @param {string} name */
function assertValidName(name) {
	if (typeof name !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(name)) {
		throw new RoleError(
			"role-name-invalid",
			"role names are 1-64 chars of letters, digits, dot, dash, underscore",
		);
	}
}

/**
 * @param {Record<string, string>} headers
 * @returns {Record<string, string>}
 */
function assertValidHeaders(headers) {
	if (
		headers === null ||
		typeof headers !== "object" ||
		Object.keys(headers).length === 0
	) {
		throw new RoleError(
			"role-headers-invalid",
			"a role needs at least one credential header",
		);
	}
	for (const [name, value] of Object.entries(headers)) {
		if (typeof value !== "string") {
			throw new RoleError(
				"role-headers-invalid",
				`header ${name} is not a string`,
			);
		}
	}
	return headers;
}

/**
 * Configure (or replace) a role. Returns metadata only — never the values.
 * @param {import("better-sqlite3").Database} db
 * @param {string} name
 * @param {Record<string, string>} headers
 * @returns {RoleMeta}
 */
export function setRole(db, name, headers) {
	assertValidName(name);
	assertValidHeaders(headers);
	const now = Date.now();
	const fingerprint = roleFingerprint(headers);
	const cipher = encryptRoleHeaders(headers);
	const existing = /** @type {{ created_ms?: number } | undefined} */ (
		db.prepare("SELECT created_ms FROM role_profile WHERE name = ?").get(name)
	);
	const createdMs =
		typeof existing?.created_ms === "number" ? existing.created_ms : now;
	db.prepare(
		`INSERT INTO role_profile (name, cipher, fingerprint, header_count, created_ms, updated_ms)
		 VALUES (@name, @cipher, @fingerprint, @headerCount, @createdMs, @updatedMs)
		 ON CONFLICT(name) DO UPDATE SET
		 	cipher = @cipher, fingerprint = @fingerprint,
		 	header_count = @headerCount, updated_ms = @updatedMs`,
	).run({
		name,
		cipher,
		fingerprint,
		headerCount: Object.keys(headers).length,
		createdMs,
		updatedMs: now,
	});
	return {
		name,
		fingerprint,
		header_count: Object.keys(headers).length,
		created_ms: createdMs,
		updated_ms: now,
	};
}

/**
 * Metadata only — the names, fingerprints and counts. Never the values.
 * @param {import("better-sqlite3").Database} db
 * @returns {RoleMeta[]}
 */
export function listRoles(db) {
	const rows = /** @type {Array<RoleMeta & Pick<RoleProfileRow, "name">>} */ (
		db
			.prepare(
				`SELECT name, fingerprint, header_count, created_ms, updated_ms
				 FROM role_profile ORDER BY name`,
			)
			.all()
	);
	return rows.map((row) => ({
		name: row.name,
		fingerprint: row.fingerprint,
		header_count: row.header_count,
		created_ms: row.created_ms,
		updated_ms: row.updated_ms,
	}));
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {string} name
 * @returns {boolean} whether a role was deleted
 */
export function deleteRole(db, name) {
	return (
		db.prepare("DELETE FROM role_profile WHERE name = ?").run(name).changes > 0
	);
}

/**
 * The configured role's fingerprint (metadata only) — null when the role is
 * unknown. Used by the matrix run to tie a replay to a configured role.
 * @param {import("better-sqlite3").Database} db
 * @param {string} name
 * @returns {string | null}
 */
export function getRoleFingerprint(db, name) {
	const row = /** @type {{ fingerprint: string } | undefined} */ (
		db.prepare("SELECT fingerprint FROM role_profile WHERE name = ?").get(name)
	);
	return row === undefined ? null : row.fingerprint;
}

/**
 * Resolve a role name to its headers — THE sender-side consumption point.
 * Unknown names and unconfigured (snapshot-merged, key-rotated) roles are
 * typed failures; nothing is sent for them.
 * @param {import("better-sqlite3").Database} db
 * @param {string} name
 * @returns {Record<string, string>}
 */
export function resolveRoleHeaders(db, name) {
	const row = /** @type {{ cipher: string, name: string } | undefined} */ (
		db.prepare("SELECT name, cipher FROM role_profile WHERE name = ?").get(name)
	);
	if (row === undefined) {
		throw new RoleError(
			"unknown-role",
			`role "${name}" is not configured (bc roles set ${name})`,
		);
	}
	if (row.cipher === "") {
		throw new RoleError(
			"role-not-configured",
			`role "${name}" exists but carries no values (snapshot import resets them — re-configure with bc roles set ${name})`,
		);
	}
	return decryptRoleHeaders(row.cipher);
}
