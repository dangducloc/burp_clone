import { findHeader, headerValues } from "../../http/model.js";

/**
 * Passive checks (M12): read-only inspection of one response. Every check is
 * a pure function over the parsed response head (and optionally the decoded
 * body text) — nothing here mutates traffic, sends requests, or touches the
 * store; the caller (REST route) decides what to do with the findings.
 *
 * @typedef {Object} PassiveFinding
 * @property {string} id - stable check id, e.g. "cookie-missing-secure"
 * @property {"low" | "medium" | "high"} severity
 * @property {string} title
 * @property {string} detail - what was observed, safe to display
 */

/**
 * Security headers every modern HTTP response should carry. Some only make
 * sense for HTML responses, others for everything.
 */
const SECURITY_HEADERS = [
	{ name: "content-security-policy", htmlOnly: false, severity: "medium" },
	{ name: "strict-transport-security", htmlOnly: false, severity: "medium" },
	{ name: "x-content-type-options", htmlOnly: false, severity: "low" },
	{ name: "x-frame-options", htmlOnly: true, severity: "low" },
	{ name: "referrer-policy", htmlOnly: true, severity: "low" },
	{ name: "permissions-policy", htmlOnly: true, severity: "low" },
];

/** Headers that commonly leak server/software versions. */
const VERSION_HEADERS = ["server", "x-powered-by", "x-aspnet-version"];

/** Body patterns that leak versions (kept narrow to avoid false positives). */
const VERSION_BODY_PATTERNS = [
	/ AppleWebKit\/537\.36 \(KHTML, like Gecko\) Chrome\/[\d.]+ Safari\/537\.36/,
	/ PHP\/[\d.]+/,
	/ Apache\/[\d.]+/,
	/ Express\/[\d.]+/,
];

/**
 * Splits one Set-Cookie value into name and its attribute token list.
 * Values may contain quoted strings with semicolons; RFC 6265 cookie-av
 * splitting on ";" is safe because quoted values are not allowed to contain
 * bare semicolons there (DQUOTE values are only in cookie-value, before the
 * first ";").
 * @param {string} value
 * @returns {{ name: string, attrs: string[] } | null} null when unparseable
 */
function parseSetCookie(value) {
	const first = value.indexOf("=");
	if (first <= 0) return null;
	const name = value.slice(0, first).trim();
	if (name === "") return null;
	const attrs = value
		.slice(first + 1)
		.split(";")
		.map((part) => part.trim().toLowerCase());
	return { name, attrs };
}

/**
 * @param {import("../../http/model.js").HttpHead} res - parsed response head
 * @param {string} [bodyText] - decoded body text (may be omitted)
 * @returns {PassiveFinding[]}
 */
export function runPassiveChecks(res, bodyText = "") {
	/** @type {PassiveFinding[]} */
	const findings = [];
	const contentType = (
		findHeader(res.headers, "content-type") ?? ""
	).toLowerCase();
	const isHtml = contentType.includes("text/html");

	for (const check of SECURITY_HEADERS) {
		if (check.htmlOnly && !isHtml) continue;
		if (findHeader(res.headers, check.name) === null) {
			findings.push({
				id: `missing-${check.name}`,
				severity: /** @type {"low" | "medium" | "high"} */ (check.severity),
				title: `Missing ${check.name}`,
				detail: isHtml
					? "no such header on an HTML response"
					: "no such header on the response",
			});
		}
	}

	for (const value of headerValues(res.headers, "set-cookie")) {
		const cookie = parseSetCookie(value);
		if (cookie === null) continue;
		if (!cookie.attrs.includes("httponly")) {
			findings.push({
				id: "cookie-missing-httponly",
				severity: "medium",
				title: "Cookie without HttpOnly",
				detail: `cookie "${cookie.name}" is readable from JavaScript`,
			});
		}
		if (!cookie.attrs.includes("secure")) {
			findings.push({
				id: "cookie-missing-secure",
				severity: "medium",
				title: "Cookie without Secure",
				detail: `cookie "${cookie.name}" may travel over plain HTTP`,
			});
		}
	}

	for (const name of VERSION_HEADERS) {
		const value = findHeader(res.headers, name);
		if (value !== null && /[\d.]/.test(value)) {
			findings.push({
				id: "version-disclosure-header",
				severity: "low",
				title: "Version disclosure in header",
				detail: `${name}: ${value}`,
			});
		}
	}

	if (bodyText !== "") {
		for (const pattern of VERSION_BODY_PATTERNS) {
			const match = pattern.exec(bodyText);
			if (match !== null) {
				findings.push({
					id: "version-disclosure-body",
					severity: "low",
					title: "Version disclosure in body",
					detail: match[0],
				});
				break;
			}
		}
	}

	return findings;
}
