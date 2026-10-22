/**
 * Scope matching (ADR-9, two-tier): manually browsed traffic is always
 * forwarded, but flows are flagged in_scope at capture time by matching the
 * target against the user's rules. A target is in scope when it matches at
 * least one enabled include rule and no enabled exclude rule.
 *
 * Regexes come from user configuration and run on parsed hostnames (never on
 * raw wire bytes), so the standard RegExp engine is acceptable here; M5
 * upgrades all untrusted-data regex to RE2 (ADR-11). Invalid patterns are
 * skipped defensively instead of breaking capture.
 */

/**
 * @typedef {Object} ScopeRuleLike
 * @property {"include" | "exclude"} kind
 * @property {string} host_regex
 * @property {string | null} path_regex
 * @property {0 | 1} enabled
 */

/**
 * @param {string} pattern
 * @returns {RegExp | null} null when the pattern does not compile
 */
function safeRegex(pattern) {
	try {
		return new RegExp(pattern, "i");
	} catch {
		return null;
	}
}

/**
 * @param {string} pattern
 * @returns {boolean} true when the pattern compiles as a RegExp
 */
export function isValidRegex(pattern) {
	return safeRegex(pattern) !== null;
}

/**
 * @param {ScopeRuleLike[]} rules
 * @param {string} host - parsed hostname (case-insensitive)
 * @param {string} [path] - request path + query, defaults to "/"
 * @returns {boolean} true when the target is in scope
 */
export function matchScope(rules, host, path = "/") {
	let included = false;
	for (const rule of rules) {
		if (rule.enabled === 0) continue;
		const hostRe = safeRegex(rule.host_regex);
		if (hostRe === null || !hostRe.test(host)) continue;
		if (typeof rule.path_regex === "string" && rule.path_regex !== "") {
			const pathRe = safeRegex(rule.path_regex);
			if (pathRe === null || !pathRe.test(path)) continue;
		}
		if (rule.kind === "exclude") return false;
		included = true;
	}
	return included;
}
