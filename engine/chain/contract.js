// Stage 4.1 — the run contract: the ONLY authority for agent sends.
//
// A contract pins the target origin, a host scope that can only narrow, and
// canonical method+route allowlists per class (read/write/probe) plus
// explicit deny routes. Every request is classified and gated BEFORE any
// socket: deny_routes win, wrong-class entries refuse, budgets default to
// zero, and lab mode requires every hop to resolve to loopback/private (or
// an operator-configured lab target) with link-local, cloud metadata,
// multicast and unspecified addresses always denied.
//
// Canonical JSON (sorted keys + version) is SHA-256 hashed; the hash binds
// the approval. No mid-run widening: a changed contract is a new run.

import { canonicalSha256 } from "../cases/canonical.js";

export const CONTRACT_VERSION = 1;

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const METHOD_PATTERN = /^[A-Z]{1,16}$/;

/**
 * Validates and normalizes a contract input. Defaults are SAFE: zero write
 * and probe budgets, empty lists. Positive budgets require explicit
 * allowlist entries (checked here) and operator approval (checked at
 * approval time).
 * @param {Record<string, unknown>} input
 * @returns {Record<string, any>} the normalized contract
 */
export function validateContract(input) {
	const c = /** @type {Record<string, any>} */ (
		typeof input === "object" && input !== null ? input : {}
	);
	if (c.version !== undefined && c.version !== CONTRACT_VERSION)
		throw new Error(`contract version must be ${CONTRACT_VERSION}`);
	const target = typeof c.target === "string" ? c.target : "";
	let parsed;
	try {
		parsed = new URL(target);
	} catch {
		throw new Error("contract.target must be an absolute origin URL");
	}
	if (parsed.pathname !== "/" && parsed.pathname !== "")
		throw new Error("contract.target must be a bare origin (no path)");
	if (parsed.username || parsed.password || parsed.hash)
		throw new Error("contract.target must not carry credentials or a fragment");
	const scope = typeof c.scope === "string" && c.scope !== "" ? c.scope : null;
	if (scope !== null) new RegExp(scope); // RE2-compatible subset; throws on junk
	const mode = c.mode === "lab" ? "lab" : c.mode === "client" ? "client" : null;
	if (mode === null) throw new Error('contract.mode must be "lab" or "client"');
	const readAllowlist = routeList(c.read_allowlist, "read", SAFE_METHODS);
	const writeAllowlist = routeList(c.write_allowlist, "write", WRITE_METHODS);
	const probeAllowlist = routeList(c.probe_allowlist, "probe", SAFE_METHODS);
	const denyRoutes = routeList(c.deny_routes, "deny", null);
	const writeBudget = intBudget(c.write_budget, "write");
	const probeBudget = intBudget(c.probe_budget, "probe");
	if (writeBudget > 0 && writeAllowlist.length === 0)
		throw new Error(
			"positive write budget requires explicit write_allowlist entries",
		);
	if (probeBudget > 0 && probeAllowlist.length === 0)
		throw new Error(
			"positive probe budget requires explicit probe_allowlist entries",
		);
	const maxSteps = positiveInt(c.max_steps, 40, "max_steps");
	const maxSends = positiveInt(c.max_sends, 60, "max_sends");
	const maxWallMs = positiveInt(c.max_wall_ms, 900_000, "max_wall_ms");
	const expiresMs = positiveInt(c.expires_ms, 3_600_000, "expires_ms");
	return {
		version: CONTRACT_VERSION,
		target: `${parsed.protocol}//${parsed.host}`,
		scope,
		mode,
		read_allowlist: readAllowlist,
		write_allowlist: writeAllowlist,
		probe_allowlist: probeAllowlist,
		deny_routes: denyRoutes,
		write_budget: writeBudget,
		probe_budget: probeBudget,
		max_steps: maxSteps,
		max_sends: maxSends,
		max_wall_ms: maxWallMs,
		expires_ms: expiresMs,
		lab_targets: Array.isArray(c.lab_targets)
			? c.lab_targets.filter((entry) => typeof entry === "string")
			: [],
	};
}

/** @param {unknown} value @param {string} name @param {Set<string> | null} allowedMethods */
function routeList(value, name, allowedMethods) {
	if (value === undefined) return [];
	if (!Array.isArray(value) || value.length > 64)
		throw new Error(`contract.${name}_allowlist must be an array (max 64)`);
	/** @type {string[]} */
	const out = [];
	for (const entry of value) {
		if (typeof entry !== "string")
			throw new Error(`contract.${name}: entries must be strings`);
		const space = entry.indexOf(" ");
		if (space === -1)
			throw new Error(`contract.${name}: entries are "METHOD ^regex$"`);
		const method = entry.slice(0, space);
		const route = entry.slice(space + 1);
		if (!METHOD_PATTERN.test(method))
			throw new Error(`contract.${name}: invalid method ${method}`);
		if (allowedMethods !== null && !allowedMethods.has(method))
			throw new Error(
				`contract.${name}: ${method} is the wrong class for ${name} routes`,
			);
		new RegExp(route); // throws on invalid patterns
		out.push(`${method} ${route}`);
	}
	return out;
}

/** @param {unknown} value @param {string} name */
function intBudget(value, name) {
	if (value === undefined) return 0;
	if (
		typeof value !== "number" ||
		!Number.isInteger(value) ||
		value < 0 ||
		value > 10_000
	)
		throw new Error(`contract.${name}_budget must be an integer 0..10000`);
	return value;
}

/** @param {unknown} value @param {number} fallback @param {string} name */
function positiveInt(value, fallback, name) {
	if (value === undefined) return fallback;
	if (typeof value !== "number" || !Number.isInteger(value) || value < 1)
		throw new Error(`contract.${name} must be a positive integer`);
	return value;
}

/**
 * Canonical SHA-256 over the normalized contract (sorted keys + version).
 * The approval binds this hash; a changed contract is a new run.
 * @param {Record<string, any>} contract validated contract
 */
export function contractHash(contract) {
	return canonicalSha256({ ...contract, version: CONTRACT_VERSION });
}

/**
 * Canonicalizes an origin-form `path?query` for allowlist matching:
 * percent-decodes then re-encodes each path segment (unreserved characters
 * survive), refuses fragments, malformed percent sequences, dot segments
 * (raw or percent-encoded — refusal beats silent resolution) and embedded
 * slashes. The query bytes are preserved verbatim (order preserved, never
 * reordered).
 * @param {string} pathWithQuery
 * @returns {string}
 */
export function canonicalPath(pathWithQuery) {
	if (pathWithQuery.includes("#"))
		throw new Error("route matching refuses fragments");
	if (!pathWithQuery.startsWith("/"))
		throw new Error("route matching applies to origin-form paths");
	const queryAt = pathWithQuery.indexOf("?");
	const rawPath =
		queryAt === -1 ? pathWithQuery : pathWithQuery.slice(0, queryAt);
	const query = queryAt === -1 ? "" : pathWithQuery.slice(queryAt);
	/** @type {string[]} */
	const resolved = [];
	for (const segment of rawPath.split("/")) {
		if (segment === "") {
			if (resolved.length === 0) resolved.push(""); // the leading slash
			continue;
		}
		let decoded;
		try {
			decoded = decodeURIComponent(segment);
		} catch {
			throw new Error("route matching refuses malformed percent-encoding");
		}
		if (decoded.includes("\0") || decoded.includes("/"))
			throw new Error("route matching refuses malformed path segments");
		if (decoded === "." || decoded === "..")
			throw new Error("route matching refuses dot segments");
		resolved.push(encodeURIComponent(decoded));
	}
	return `${resolved.join("/")}${query}`;
}

/**
 * @param {string} entry `METHOD ^regex$`
 * @param {string} method
 * @param {string} canonicalPathValue
 */
function routeMatches(entry, method, canonicalPathValue) {
	const space = entry.indexOf(" ");
	if (space === -1) return false;
	if (entry.slice(0, space) !== method) return false;
	return new RegExp(entry.slice(space + 1)).test(canonicalPathValue);
}

/**
 * Classifies and gates ONE request against the contract. Throws typed
 * refusals BEFORE any socket; the caller audits the refusal.
 * @param {Record<string, any>} contract validated contract
 * @param {{ method: string, pathWithQuery: string, probe?: boolean }} request
 * @returns {{ class: "read" | "write", probe: boolean }}
 */
export function gateRequest(
	contract,
	{ method, pathWithQuery, probe = false },
) {
	const canonical = canonicalPath(pathWithQuery);
	const denyRoutes = /** @type {string[]} */ (contract.deny_routes ?? []);
	if (denyRoutes.some((entry) => routeMatches(entry, method, canonical)))
		throw new ContractRefusal("denied-route", `${method} ${canonical}`);
	const isWrite = WRITE_METHODS.has(method);
	const kind = isWrite ? "write" : "read";
	const allowlist = /** @type {string[]} */ (
		isWrite ? (contract.write_allowlist ?? []) : (contract.read_allowlist ?? [])
	);
	if (!allowlist.some((entry) => routeMatches(entry, method, canonical)))
		throw new ContractRefusal(
			`not-in-${kind}-allowlist`,
			`${method} ${canonical}`,
		);
	if (isWrite && Number(contract.write_budget ?? 0) <= 0)
		throw new ContractRefusal("write-budget-zero", `${method} ${canonical}`);
	if (probe) {
		const probeAllowlist = /** @type {string[]} */ (
			contract.probe_allowlist ?? []
		);
		if (!probeAllowlist.some((entry) => routeMatches(entry, method, canonical)))
			throw new ContractRefusal(
				"not-in-probe-allowlist",
				`${method} ${canonical}`,
			);
		if (Number(contract.probe_budget ?? 0) <= 0)
			throw new ContractRefusal("probe-budget-zero", `${method} ${canonical}`);
	}
	return { class: kind, probe };
}

export class ContractRefusal extends Error {
	/**
	 * @param {string} code
	 * @param {string} detail
	 */
	constructor(code, detail) {
		super(`${code}: ${detail}`);
		this.code = code;
	}
}
