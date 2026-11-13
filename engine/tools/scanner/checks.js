/**
 * The scanner's check catalogue (post-MVP backlog: lightweight active scanner).
 *
 * Four checks, every one of them **evidence-based and read-only**. A payload
 * is a question — "do you reflect this?", "do you leak a parser error?", "do
 * you redirect to my marker host?", "can I read a file outside the web root?"
 * — never a write. No check tries to defeat a filter, chain a payload or
 * guess a bypass: a hit is reported with its evidence, a miss is silence.
 *
 * `detect(context)` is pure, so the whole catalogue is unit-tested without a
 * network (`tests/scanner-checks.test.js`). The manager never invents a
 * finding: it stores exactly what `detect` returns.
 *
 * Payload hygiene is enforced by a test: payloads must not contain `&`, `=`,
 * `#` or whitespace, so splicing one into a query string or an
 * `application/x-www-form-urlencoded` body cannot re-frame the request.
 */

import { findHeader } from "../../http/model.js";
import { parseResponse } from "../../http/parser.js";

/** The host the open-redirect probe points at. `.invalid` never resolves. */
export const REDIRECT_MARKER_HOST = "bcmarker.invalid";

/** The token the reflection probe uses; it has no reason to appear in a page. */
export const REFLECTION_MARKER = "bcsx7\"'>";

/**
 * @typedef {Object} CheckContext
 * @property {string} payload - the exact payload that was sent
 * @property {number | null} status
 * @property {Buffer} head - the response head as received
 * @property {Buffer} body
 * @property {{ status: number | null, head: Buffer, body: Buffer } | null} baseline
 *   - the unmodified request's response, or null when no baseline ran
 */

/**
 * @typedef {Object} CheckFinding
 * @property {"low" | "medium" | "high"} severity
 * @property {string} title
 * @property {string} evidence - a short excerpt, never a whole body
 */

/**
 * @typedef {Object} ScannerCheck
 * @property {string} id
 * @property {string} title
 * @property {string} description
 * @property {string[]} payloads
 * @property {(ctx: CheckContext) => CheckFinding | null} detect
 */

/** @param {Buffer} buf @returns {string} */
const latin1 = (buf) => buf.toString("latin1");

/**
 * A window of text around a match, with control characters made visible so a
 * finding cannot smuggle a terminal escape or a newline into the UI.
 * @param {string} text
 * @param {number} index
 * @param {number} [radius]
 * @returns {string}
 */
export function excerpt(text, index, radius = 70) {
	const start = Math.max(0, index - radius);
	const end = Math.min(text.length, index + radius);
	let visible = "";
	for (const char of text.slice(start, end)) {
		const code = char.charCodeAt(0);
		if (code === 10) visible += "\\n";
		else if (code === 13) visible += "\\r";
		else if (code === 9) visible += "\\t";
		else if (code < 32 || code === 127) visible += ".";
		else visible += char;
	}
	return visible.replaceAll(/\s{3,}/g, "  ");
}

/**
 * @param {Buffer} head
 * @param {string} name
 * @returns {string | null}
 */
function headerValue(head, name) {
	if (head.length === 0) return null;
	const parsed = parseResponse(head);
	return findHeader(parsed.headers, name);
}

/**
 * HTML-escapes a payload the way an application's template engine would, so
 * "reflected but escaped" can be told apart from "reflected unescaped".
 * @param {string} value
 * @returns {string}
 */
export function escapeHtml(value) {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");
}

/**
 * Database error strings. These are *our* patterns over *their* data — the
 * untrusted direction is the response text, which never becomes a pattern
 * (ADR-11 applies to running user-supplied regexes, not to literals here).
 */
export const SQL_ERROR_SIGNATURES = [
	/you have an error in your sql syntax/i,
	/warning\s*:\s*mysqli?_\w+\s*\(/i,
	/unclosed quotation mark after the character string/i,
	/quoted string not properly terminated/i,
	/postgresql.{0,40}error/i,
	/pg_query\(\)|pg_exec\(\)/i,
	/sqlite3?::|sqlite\/jdbcexception|unable to open database file/i,
	/ora-\d{4,5}:/i,
	/microsoft ole db provider for sql server/i,
	/sqlstate\[[0-9a-z]+\]/i,
	/\bmariadb\b.{0,40}(syntax|error)/i,
	/\bsyntax error\b.{0,40}\bnear\b/i,
];

/** Files whose content proves a traversal actually read something. */
export const TRAVERSAL_SIGNATURES = [
	/root:[x*]:0:0:/, // /etc/passwd
	/\[(fonts|extensions)\][\r\n]/, // windows/win.ini
	/\[boot loader\]/, // windows/boot.ini
];

/**
 * @param {string} source
 * @param {RegExp[]} patterns
 * @returns {{ index: number, match: string } | null}
 */
function firstSignature(source, patterns) {
	for (const pattern of patterns) {
		const match = pattern.exec(source);
		if (match !== null) {
			return { index: match.index, match: match[0] };
		}
	}
	return null;
}

/**
 * The catalogue, in report order. Severity is the severity *of a hit*.
 * @type {ScannerCheck[]}
 */
export const CHECKS = [
	{
		id: "xss-reflect",
		title: "Input reflected unescaped (possible XSS)",
		description:
			"A token carrying quote and angle characters comes back verbatim, so the value is being written into the response without HTML escaping. Escaped reflections are reported as low.",
		payloads: [REFLECTION_MARKER],
		detect: (ctx) => {
			const body = latin1(ctx.body);
			const at = body.indexOf(ctx.payload);
			if (at !== -1) {
				return {
					severity: "high",
					title: "Payload reflected unescaped in the response body",
					evidence: excerpt(body, at),
				};
			}
			const escaped = escapeHtml(ctx.payload);
			const escapedAt = body.indexOf(escaped);
			if (escapedAt !== -1) {
				return {
					severity: "low",
					title: "Payload reflected but HTML-escaped",
					evidence: excerpt(body, escapedAt),
				};
			}
			return null;
		},
	},
	{
		id: "sqli-error",
		title: "SQL error surfaced by an injected quote",
		description:
			"A single quote (and a quote plus double quote) makes the server answer with a database error string that the unmodified request did not produce.",
		payloads: ["'", "'\""],
		detect: (ctx) => {
			const source = `${latin1(ctx.head)}\n${latin1(ctx.body)}`;
			const hit = firstSignature(source, SQL_ERROR_SIGNATURES);
			if (hit === null) return null;
			if (ctx.baseline !== null) {
				const base = `${latin1(ctx.baseline.head)}\n${latin1(ctx.baseline.body)}`;
				// the page already shows this error: not evidence of injection
				if (firstSignature(base, SQL_ERROR_SIGNATURES)?.match === hit.match) {
					return null;
				}
			}
			return {
				severity: "high",
				title: "Database error, injected quote",
				evidence: excerpt(source, hit.index),
			};
		},
	},
	{
		id: "open-redirect",
		title: "Open redirect through an injected URL",
		description:
			"The value is used in a redirect target: a 3xx Location (or a Refresh header) points at the marker host instead of staying on the scanned origin.",
		payloads: [`https://${REDIRECT_MARKER_HOST}/bc`],
		detect: (ctx) => {
			if (ctx.status === null || ctx.status < 300 || ctx.status >= 400) {
				return null;
			}
			const location = headerValue(ctx.head, "location");
			if (location?.includes(REDIRECT_MARKER_HOST)) {
				return {
					severity: "medium",
					title: "Redirect target taken from the injected value",
					evidence: `Location: ${location}`,
				};
			}
			const refresh = headerValue(ctx.head, "refresh");
			if (refresh?.includes(REDIRECT_MARKER_HOST)) {
				return {
					severity: "medium",
					title: "Meta-refresh target taken from the injected value",
					evidence: `Refresh: ${refresh}`,
				};
			}
			return null;
		},
	},
	{
		id: "path-traversal",
		title: "Path traversal read a file outside the web root",
		description:
			"A dot-dot path returns a well-known file's content (an account line from /etc/passwd, a section header from win.ini).",
		payloads: [
			"../../../../../../etc/passwd",
			"..\\..\\..\\..\\..\\..\\windows\\win.ini",
		],
		detect: (ctx) => {
			const body = latin1(ctx.body);
			const hit = firstSignature(body, TRAVERSAL_SIGNATURES);
			if (hit === null) return null;
			if (ctx.baseline !== null) {
				const base = latin1(ctx.baseline.body);
				if (firstSignature(base, TRAVERSAL_SIGNATURES) !== null) return null;
			}
			return {
				severity: "high",
				title: "File content returned for a traversal path",
				evidence: excerpt(body, hit.index),
			};
		},
	},
];

/** Every check id, for validation and display. */
export const CHECK_IDS = CHECKS.map((check) => check.id);

/**
 * @param {string} id
 * @returns {ScannerCheck}
 */
export function checkById(id) {
	const check = CHECKS.find((c) => c.id === id);
	if (check === undefined) {
		throw new Error(`unknown check: ${id}`);
	}
	return check;
}

/**
 * The checks a scan will run, in catalogue order.
 * @param {string[] | undefined} ids - undefined means "all"
 * @returns {ScannerCheck[]}
 */
export function selectChecks(ids) {
	if (ids === undefined || ids.length === 0) return CHECKS;
	return CHECKS.filter((check) => ids.includes(check.id));
}
