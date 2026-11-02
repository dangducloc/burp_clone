import { findHeader, headerValues } from "../../http/model.js";

/**
 * Passive checks (M12): read-only inspection of one response. Every check is
 * a pure function over the parsed response head (and optionally the decoded
 * body text) — nothing here mutates traffic, sends requests, or touches the
 * store; the caller (REST route) decides what to do with the findings.
 *
 * Two rules keep the findings storable and meaningful:
 * - `detail` is unique per occurrence (the cookie index / header index is
 *   part of it), because the store keys findings by (flow, check, detail) —
 *   two cookies with the same name must not collide.
 * - scheme-aware checks (HSTS, cookie `Secure`) only fire on https: they
 *   would be noise on a plain-HTTP lab response.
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
	{
		name: "content-security-policy",
		htmlOnly: false,
		severity: "medium",
		httpsOnly: false,
	},
	{
		name: "strict-transport-security",
		htmlOnly: false,
		severity: "medium",
		httpsOnly: true,
	},
	{
		name: "x-content-type-options",
		htmlOnly: false,
		severity: "low",
		httpsOnly: false,
	},
	{
		name: "x-frame-options",
		htmlOnly: true,
		severity: "low",
		httpsOnly: false,
	},
	{
		name: "referrer-policy",
		htmlOnly: true,
		severity: "low",
		httpsOnly: false,
	},
	{
		name: "permissions-policy",
		htmlOnly: true,
		severity: "low",
		httpsOnly: false,
	},
];

/** Headers that commonly leak server/software versions. */
const VERSION_HEADERS = ["server", "x-powered-by", "x-aspnet-version"];

/**
 * Body patterns that leak versions. Kept narrow: a browser User-Agent
 * (AppleWebKit/Chrome…) says nothing about the server, so it is not a
 * version disclosure.
 */
const VERSION_BODY_PATTERNS = [
	/ PHP\/[\d.]+/,
	/ Apache\/[\d.]+/,
	/ nginx\/[\d.]+/,
	/ Express\/[\d.]+/,
	/ Tomcat\/[\d.]+/,
];

/**
 * Splits one Set-Cookie value into name, value and its attribute token list.
 *
 * Only the part *after* the first ";" holds attributes — a cookie value may
 * legally contain the words "httponly" or "secure" (e.g. `token=secure`),
 * and treating those as attributes would hide a real finding.
 * @param {string} value
 * @returns {{ name: string, value: string, attrs: string[] } | null} null when unparseable
 */
function parseSetCookie(value) {
	const first = value.indexOf("=");
	if (first <= 0) return null;
	const name = value.slice(0, first).trim();
	if (name === "") return null;
	const rest = value.slice(first + 1);
	const semi = rest.indexOf(";");
	const cookieValue = (semi === -1 ? rest : rest.slice(0, semi)).trim();
	const attrs =
		semi === -1
			? []
			: rest
					.slice(semi + 1)
					.split(";")
					.map((part) => part.trim().toLowerCase())
					.filter((part) => part !== "");
	return { name, value: cookieValue, attrs };
}

/**
 * @param {import("../../http/model.js").HttpHead} res - parsed response head
 * @param {string} [bodyText] - decoded body text (may be omitted)
 * @param {{ scheme?: "http" | "https" }} [opts]
 * @returns {PassiveFinding[]}
 */
export function runPassiveChecks(res, bodyText = "", opts = {}) {
	/** @type {PassiveFinding[]} */
	const findings = [];
	const scheme = opts.scheme ?? "http";
	const contentType = (
		findHeader(res.headers, "content-type") ?? ""
	).toLowerCase();
	const isHtml = contentType.includes("text/html");

	for (const check of SECURITY_HEADERS) {
		if (check.htmlOnly && !isHtml) continue;
		if (check.httpsOnly && scheme !== "https") continue;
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

	const cookies = headerValues(res.headers, "set-cookie");
	cookies.forEach((value, index) => {
		const cookie = parseSetCookie(value);
		if (cookie === null) return;
		// the index keeps the detail unique per occurrence
		const where = `cookie "${cookie.name}" (#${index + 1})`;
		if (!cookie.attrs.includes("httponly")) {
			findings.push({
				id: "cookie-missing-httponly",
				severity: "medium",
				title: "Cookie without HttpOnly",
				detail: `${where} is readable from JavaScript`,
			});
		}
		if (scheme === "https" && !cookie.attrs.includes("secure")) {
			findings.push({
				id: "cookie-missing-secure",
				severity: "medium",
				title: "Cookie without Secure",
				detail: `${where} may travel over plain HTTP`,
			});
		}
	});

	VERSION_HEADERS.forEach((name) => {
		headerValues(res.headers, name).forEach((value, index) => {
			if (!/[\d.]/.test(value)) return;
			findings.push({
				id: "version-disclosure-header",
				severity: "low",
				title: "Version disclosure in header",
				detail: `${name}: ${value} (#${index + 1})`,
			});
		});
	});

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
