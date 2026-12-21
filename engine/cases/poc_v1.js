// Stage 2.3 — POC format v1: a replay TEMPLATE, not raw bytes. Role values
// and derived values (CSRF/session tokens extracted from a named control
// response) exist only as placeholders; materialization happens engine-side,
// in sender-adjacent code, and its only Stage 2 consumer is the raw local
// `repeater_poc` hand-off (trusted UI, sends nothing). repeater_poc stays the
// separate raw artifact; the template hash covers placeholders, never
// materialized values, so it is stable across token rotation (I-27).

import { flowMessage } from "../api/rest_serialize.js";
import {
	CREDENTIAL_HEADERS,
	resolveRoleHeaders,
	withRoleCredentials,
} from "../authz/index.js";
import { extractTokens, substituteTokens } from "../tools/macro/extract.js";
import { canonicalSha256 } from "./canonical.js";

const MAX_TEMPLATE_BYTES = 256 * 1024;
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const NAME_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;
const HEADER_NAME_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const METHOD_PATTERN = /^[A-Z]{1,16}$/;

/** @param {unknown} value @param {string} message @returns {Record<string, unknown>} */
function asObject(value, message) {
	if (typeof value !== "object" || value === null || Array.isArray(value))
		throw new Error(message);
	return /** @type {Record<string, unknown>} */ (value);
}

/** @param {string} path */
function validatePath(path) {
	if (typeof path !== "string" || !path.startsWith("/"))
		throw new Error("poc template: request.path must start with /");
	if (path.length > 8192)
		throw new Error("poc template: request.path too long");
	if (/[\r\n\0]/.test(path))
		throw new Error("poc template: request.path contains control characters");
	if (path.includes("\\") || path.includes("#"))
		throw new Error(
			"poc template: request.path contains backslash or fragment",
		);
	// Dot segments, raw or percent-encoded, are traversal — refused at build time.
	const decoded = path.toLowerCase().replace(/%2e/g, ".");
	for (const segment of decoded.split("?")[0].split("/")) {
		if (segment === "..")
			throw new Error("poc template: request.path contains a dot segment");
	}
}

/**
 * Validates the template shape and refuses inline credentials: a credential
 * header must be carried by the role profile, never stored in the template.
 * @param {unknown} template
 * @returns {Record<string, unknown>} the validated template
 */
export function validatePocTemplate(template) {
	const tpl = asObject(template, "poc template must be an object");
	if (tpl.version !== 1) throw new Error("poc template: version must be 1");
	const request = asObject(
		tpl.request,
		"poc template: request must be an object",
	);
	if (
		typeof request.method !== "string" ||
		!METHOD_PATTERN.test(request.method)
	)
		throw new Error(
			"poc template: request.method must be an upper-case method token",
		);
	if (request.scheme !== "http" && request.scheme !== "https")
		throw new Error("poc template: request.scheme must be http or https");
	if (
		typeof request.host !== "string" ||
		request.host === "" ||
		request.host.length > 253
	)
		throw new Error("poc template: request.host is required");
	if (
		!Number.isInteger(request.port) ||
		Number(request.port) < 1 ||
		Number(request.port) > 65535
	)
		throw new Error("poc template: request.port must be 1..65535");
	validatePath(String(request.path ?? ""));
	const headers = request.headers;
	if (headers !== undefined) {
		if (!Array.isArray(headers) || headers.length > 64)
			throw new Error(
				"poc template: request.headers must be an array (max 64)",
			);
		for (const entry of headers) {
			const header = asObject(entry, "poc template: header must be an object");
			if (
				typeof header.name !== "string" ||
				!HEADER_NAME_PATTERN.test(header.name)
			)
				throw new Error("poc template: invalid header name");
			if (typeof header.value !== "string" || header.value.length > 8192)
				throw new Error("poc template: invalid header value");
			if (
				CREDENTIAL_HEADERS.has(header.name.toLowerCase()) &&
				!header.value.includes("{{")
			) {
				throw new Error(
					`poc-credential-inline: ${header.name.toLowerCase()} must come from a role profile, not template bytes`,
				);
			}
		}
	}
	if (request.body_b64 !== undefined) {
		if (typeof request.body_b64 !== "string" || request.body_b64.length === 0)
			throw new Error(
				"poc template: body_b64 must be a non-empty base64 string",
			);
		const body = Buffer.from(request.body_b64, "base64");
		if (body.length > MAX_BODY_BYTES)
			throw new Error("poc template: body too large");
	}
	if (tpl.role !== undefined) {
		if (typeof tpl.role !== "string" || !NAME_PATTERN.test(tpl.role))
			throw new Error("poc template: role must be a role profile name");
	}
	const derived = tpl.derived;
	if (derived !== undefined) {
		if (!Array.isArray(derived) || derived.length > 16)
			throw new Error("poc template: derived must be an array (max 16)");
		const names = new Set();
		for (const entry of derived) {
			const decl = asObject(
				entry,
				"poc template: derived entry must be an object",
			);
			if (typeof decl.name !== "string" || !NAME_PATTERN.test(decl.name))
				throw new Error("poc template: invalid derived name");
			if (names.has(decl.name))
				throw new Error(`poc template: duplicate derived name ${decl.name}`);
			names.add(decl.name);
			if (
				decl.from_role !== "baseline" &&
				decl.from_role !== "proof" &&
				decl.from_role !== "retest"
			)
				throw new Error(
					"poc template: derived.from_role must be baseline, proof or retest",
				);
			if (
				typeof decl.pattern !== "string" ||
				decl.pattern === "" ||
				decl.pattern.length > 2048
			)
				throw new Error(
					"poc template: derived.pattern must be a short RE2 pattern",
				);
			new RegExp(decl.pattern); // throws on invalid patterns (RE2-compatible subset enforced at extraction)
		}
	}
	return tpl;
}

/**
 * @param {unknown} template
 * @returns {string} canonical SHA-256 over the template (placeholders only —
 * no materialized values exist inside a template, so rotation never moves it)
 */
export function pocTemplateHash(template) {
	return canonicalSha256(validatePocTemplate(template));
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {{
 *   investigationId?: number | null, name?: string, template: unknown,
 *   expectation?: Record<string, unknown>, environmentFingerprint?: string,
 *   expiresMs?: number | null,
 * }} input
 */
export function createPocTemplate(db, input) {
	const template = validatePocTemplate(input.template);
	const serialized = JSON.stringify(template);
	if (serialized.length > MAX_TEMPLATE_BYTES)
		throw new Error("poc template too large");
	const info = db
		.prepare(
			`INSERT INTO poc_template (investigation_id, name, template_json, template_hash,
			 expectation_json, environment_fingerprint, created_ms, expires_ms)
			 VALUES (@investigationId, @name, @templateJson, @templateHash, @expectationJson,
			 @environmentFingerprint, @createdMs, @expiresMs)`,
		)
		.run({
			investigationId: input.investigationId ?? null,
			name: input.name ?? "",
			templateJson: serialized,
			templateHash: canonicalSha256(template),
			expectationJson:
				input.expectation === undefined
					? ""
					: JSON.stringify(input.expectation),
			environmentFingerprint: input.environmentFingerprint ?? "",
			createdMs: Date.now(),
			expiresMs: input.expiresMs ?? null,
		});
	return getPocTemplate(db, Number(info.lastInsertRowid));
}

/** @param {import("better-sqlite3").Database} db @param {number} id */
export function getPocTemplate(db, id) {
	return /** @type {Record<string, unknown> | undefined} */ (
		db.prepare("SELECT * FROM poc_template WHERE id = ?").get(id)
	);
}

/** @param {import("better-sqlite3").Database} db @param {number} investigationId */
export function listPocTemplates(db, investigationId) {
	return /** @type {Record<string, unknown>[]} */ (
		db
			.prepare(
				"SELECT * FROM poc_template WHERE investigation_id = ? ORDER BY id DESC",
			)
			.all(investigationId)
	);
}

/**
 * Newest evidence flow linked to the case under the given role.
 * @param {import("better-sqlite3").Database} db
 * @param {number} investigationId
 * @param {string} role
 */
function newestEvidenceFlow(db, investigationId, role) {
	const row = /** @type {{ evidence_id: number } | undefined} */ (
		db
			.prepare(
				`SELECT evidence_id FROM evidence_link
				 WHERE investigation_id = ? AND kind = 'flow' AND role = ?
				 ORDER BY created_ms DESC, id DESC LIMIT 1`,
			)
			.get(investigationId, role)
	);
	return row?.evidence_id;
}

/**
 * Materializes the template into raw request bytes. Engine-internal: role
 * values resolve here (sender-adjacent), derived values extract from the
 * named control response fresh on every call — a rotating CSRF token is
 * re-extracted each replay. Nothing is sent and nothing is exposed through
 * MCP output.
 * @param {import("better-sqlite3").Database} db
 * @param {import("../store/blobs.js").BlobStore | null} blobStore
 * @param {number} pocId
 * @param {{ now?: number }} [opts]
 * @returns {{ raw: Buffer, tokens: Record<string, string>, role: string | null, templateHash: string }}
 */
export function materializePoc(db, blobStore, pocId, opts = {}) {
	const row = getPocTemplate(db, pocId);
	if (row === undefined) throw new Error("poc-template-not-found");
	const now = opts.now ?? Date.now();
	if (
		row.expires_ms !== null &&
		row.expires_ms !== undefined &&
		Number(row.expires_ms) < now
	)
		throw new Error("poc-expired");
	const template = validatePocTemplate(JSON.parse(String(row.template_json)));
	const request = /** @type {Record<string, unknown>} */ (template.request);
	const caseId = row.investigation_id;

	// Derived values: extracted from the named control/baseline response.
	/** @type {Record<string, string>} */
	const tokens = {};
	const declarations = /** @type {Array<Record<string, unknown>>} */ (
		template.derived ?? []
	);
	for (const decl of declarations) {
		if (caseId === null || caseId === undefined)
			throw new Error(
				`derived-value-unavailable: ${decl.name} (template is not attached to a case)`,
			);
		const flowId = newestEvidenceFlow(
			db,
			Number(caseId),
			String(decl.from_role),
		);
		if (flowId === undefined)
			throw new Error(
				`derived-value-unavailable: ${decl.name} (no ${decl.from_role} evidence flow)`,
			);
		const resRaw = flowMessage(db, blobStore, flowId, "res");
		if (resRaw === null)
			throw new Error(
				`derived-value-unavailable: ${decl.name} (control response unavailable)`,
			);
		const { tokens: extracted, missing } = extractTokens(
			[{ name: String(decl.name), pattern: String(decl.pattern) }],
			resRaw,
		);
		if (
			missing.includes(String(decl.name)) ||
			extracted[/** @type {string} */ (decl.name)] === undefined
		)
			throw new Error(
				`derived-value-unavailable: ${decl.name} (pattern did not match the control response)`,
			);
		tokens[String(decl.name)] = extracted[/** @type {string} */ (decl.name)];
	}

	// Assemble the request bytes with placeholders still in place. The Host
	// header names the pinned origin: the port rides along unless it is the
	// scheme's default (RFC 7230) — a template aimed at a lab port would
	// otherwise materialize a Host that no virtual host or contract pin
	// accepts.
	/** @type {string[]} */
	const headLines = [`${request.method} ${request.path} HTTP/1.1`];
	const defaultPort = request.scheme === "https" ? 443 : 80;
	const hostHeader =
		Number(request.port) === defaultPort
			? String(request.host)
			: `${request.host}:${request.port}`;
	/** @type {Array<[string, string]>} */
	const headers = [["host", hostHeader]];
	for (const entry of /** @type {Array<Record<string, unknown>>} */ (
		request.headers ?? []
	)) {
		headers.push([String(entry.name).toLowerCase(), String(entry.value)]);
	}
	if (!headers.some(([name]) => name === "host"))
		headers.unshift(["host", hostHeader]);
	let body = Buffer.alloc(0);
	if (request.body_b64 !== undefined)
		body = Buffer.from(String(request.body_b64), "base64");
	const bodyText = body.toString("latin1");
	for (const [name, value] of headers) headLines.push(`${name}: ${value}`);
	/** @type {Buffer} */
	let raw = Buffer.from(
		`${headLines.join("\r\n")}\r\n\r\n${bodyText}`,
		"latin1",
	);

	const substituted = substituteTokens(raw, tokens);
	if (substituted.missing.length > 0)
		throw new Error(
			`derived-value-unavailable: ${substituted.missing.join(", ")}`,
		);
	raw = substituted.raw;

	// Role values resolve here only (sender-adjacent), never in the template.
	const role = typeof template.role === "string" ? template.role : null;
	if (role !== null) {
		const roleHeaders = resolveRoleHeaders(db, role);
		raw = withRoleCredentials(raw, roleHeaders);
	}
	return { raw, tokens, role, templateHash: String(row.template_hash) };
}
