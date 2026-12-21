// Stage 2.6 — whole-path mutation (`set_path`): percent-encodes reserved and
// non-ASCII characters per segment, preserves the query bytes and the head
// framing, and refuses traversal. Nothing here opens a connection; the scope
// re-check keeps a path change from smuggling the request outside the
// engagement before the sender's own ADR-9 gate runs again.
import { matchScope } from "../../pipeline/scope.js";
import { listScopeRules } from "../../store/repo.js";

/** @typedef {{ code: string, message: string }} WriteRefusal */

/**
 * Builds a shaped refusal so call sites stay short.
 * @param {string} code
 * @param {string} message
 * @returns {{ code: string, message: string }}
 */
function refusal(code, message) {
	return { code, message };
}

/**
 * Whole-path mutation with its scope re-check (Stage 2.6): a path change can
 * move the request to a different scope area — re-check before anyone can
 * park or send the bytes (the sender re-checks again).
 * @param {{ db: import("better-sqlite3").Database }} ctx
 * @param {Record<string, any>} baselineFlow the recorded flow providing host/scheme/port
 * @param {Buffer} raw the baseline request bytes
 * @param {string} value the new path (no query)
 * @returns {{ raw: Buffer, scheme: "http" | "https", port: number | undefined } | WriteRefusal}
 */
export function applySetPath(ctx, baselineFlow, raw, value) {
	const mutated = applyPathMutation(raw, value);
	if ("code" in mutated) return mutated;
	const newPath =
		/^([A-Za-z]+)[ \t]+([^ \t]+)/.exec(mutated.toString("latin1"))?.[2] ?? "/";
	const inScope = matchScope(
		listScopeRules(ctx.db),
		baselineFlow.host,
		newPath.split("?")[0] || "/",
	);
	if (!inScope) {
		return refusal(
			"out-of-scope",
			`mutated path ${newPath} is outside the engagement scope`,
		);
	}
	return {
		raw: mutated,
		scheme: baselineFlow.scheme === "https" ? "https" : "http",
		port: baselineFlow.port,
	};
}

/**
 * Whole-path mutation (`set_path`). Percent-encodes reserved and
 * non-ASCII characters per segment, preserves the query bytes and the head
 * framing, and refuses traversal: dot segments, raw or percent-encoded, back
 * slashes, fragments and control characters never reach the wire.
 * @param {Buffer} raw
 * @param {string} value the new path (no query)
 * @returns {Buffer | WriteRefusal}
 */
export function applyPathMutation(raw, value) {
	const text = raw.toString("latin1");
	const headEnd = text.indexOf("\r\n\r\n");
	if (headEnd === -1) {
		return refusal("baseline-invalid", "request head is not terminated");
	}
	const lineMatch = /^([A-Za-z]+)[ \t]+(\S+)[ \t]+(HTTP\/\S+)(\r\n)/.exec(text);
	if (lineMatch === null) {
		return refusal("baseline-invalid", "cannot parse the request line");
	}
	const [, method, target, version] = lineMatch;
	if (target === undefined || !target.startsWith("/")) {
		return refusal(
			"path-mutation-unsupported",
			"set_path applies to origin-form targets only (absolute-form refused)",
		);
	}
	if (typeof value !== "string" || value.length === 0 || value.length > 8192) {
		return refusal(
			"invalid-mutation-value",
			"path must be a non-empty string (max 8192)",
		);
	}
	if (/[\r\n\0]/.test(value) || value.includes("#") || value.includes("\\")) {
		return refusal(
			"invalid-mutation-value",
			"path must not contain control characters, fragments or backslashes",
		);
	}
	if (value.includes("?")) {
		return refusal(
			"invalid-mutation-value",
			"set_path changes the path only — the query is preserved as-is",
		);
	}
	const decoded = value.toLowerCase().replaceAll("%2e", ".");
	for (const segment of decoded.split("/")) {
		if (segment === "..") {
			return refusal("path-traversal-refused", "dot segments are refused");
		}
	}
	const encoded = value
		.split("/")
		.map((segment) => (segment === "" ? "" : encodeURIComponent(segment)))
		.join("/");
	const queryAt = target.indexOf("?");
	const query = queryAt === -1 ? "" : target.slice(queryAt);
	const newLine = `${method} ${encoded}${query} ${version}\r\n`;
	const spliced = `${newLine}${text.slice(lineMatch[0].length)}`;
	return Buffer.from(spliced, "latin1");
}
