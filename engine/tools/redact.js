// Secret redaction for egress surfaces (Phase 3 Stage 1.2).
//
// The data model has three artifact classes:
//   1. RAW LOCAL — original wire bytes, `repeater_poc`, raw project backup.
//      Trusted-local only (the UI/REST inspection path); never egress
//      unredacted, never exported unredacted.
//   2. REPLAY TEMPLATES / OPAQUE HANDLES — role placeholders + declared
//      derived-value bindings, resolved inside the engine. (The mutation
//      handle lands with the Stage 4 materialiser; until then the egress
//      shapes below are redacted and marked.)
//   3. REDACTED EVIDENCE — the only form allowed in MCP output, audit,
//      reports, logs and shared exports.
//
// This module is the redaction pipeline for class 3. It masks secret SHAPES:
// credential header values, bearer/basic tokens, URL userinfo + query tokens,
// password-like JSON/form fields, Luhn-valid PANs and known provider key
// prefixes — plus operator custom patterns (BC_REDACT_EXTRA).
//
// False-positive policy (stated, per the plan): the patterns are deliberately
// narrow — field-name based, Luhn-validated, or known-prefix based. Over-
// masking is acceptable (evidence keeps hashes, lengths and the trusted-local
// raw view for review); unknown shapes are the custom-pattern hook's job and
// the CI secret scan's. A standalone JWT is NOT masked on purpose: it is an
// analysis target (the Decoder exists for it) and its secrets travel in the
// Authorization header — which IS masked.
//
// Redaction is a VIEW transformation: stored raw bytes are untouched (ADR-2).

/**
 * Credential header names whose values are masked on every egress surface.
 */
export const EGRESS_CREDENTIAL_HEADERS = new Set([
	"authorization",
	"proxy-authorization",
	"cookie",
	"set-cookie",
	"x-api-key",
]);

/**
 * The marker every redaction leaves: [redacted:<kind>]
 * @param {string} kind
 */
const marker = (kind) => `[redacted:${kind}]`;

/**
 * Luhn checksum — PAN masking only fires on a real checksum match.
 * @param {string} digits
 */
function luhnValid(digits) {
	let sum = 0;
	let double = false;
	for (let i = digits.length - 1; i >= 0; i -= 1) {
		let digit = digits.charCodeAt(i) - 48;
		if (double) {
			digit *= 2;
			if (digit > 9) digit -= 9;
		}
		sum += digit;
		double = !double;
	}
	return sum % 10 === 0;
}

/**
 * The text patterns, in application order. Each entry: kind (the marker) +
 * regex (global) + replace. Value-preserving groups keep the syntax visible
 * (a masked `password": "…"` still shows the field name).
 * @type {Array<{ kind: string, re: RegExp, replace: string }>}
 */
const TEXT_PATTERNS = [
	// credential header LINES (raw heads in text, logs)
	{
		kind: "credential-header",
		re: /^(\s*(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key)\s*:\s*)\S.*$/gim,
		replace: `$1${marker("credential-header")}`,
	},
	// credential headers inside quoted export snippets (-H 'Cookie: …')
	{
		kind: "credential-header",
		re: /((?:authorization|proxy-authorization|cookie|set-cookie|x-api-key)\s*:\s*)[^\n'"]+/gi,
		replace: `$1${marker("credential-header")}`,
	},
	// bearer/basic token VALUES anywhere in text
	{
		kind: "token",
		re: /\b(Bearer|Basic)\s+[A-Za-z0-9\-._~+/]+={0,2}/gi,
		replace: `$1 ${marker("token")}`,
	},
	// URL userinfo passwords: //user:pass@host
	{
		kind: "userinfo",
		re: /(\/\/[^/\s@'"]*:)[^/\s@'"]*(@)/g,
		replace: `$1${marker("userinfo")}$2`,
	},
	// URL query tokens: ?token=…&sig=…&api_key=… (group 1 keeps the `?name=`
	// prefix; the value is replaced)
	{
		kind: "query-token",
		re: /([?&](?:token|key|sig|signature|secret|password|passwd|pwd|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth)=)[^&\s"'<>)]+/gi,
		replace: `$1${marker("query-token")}`,
	},
	// JSON password-like fields: "password": "…"
	{
		kind: "field",
		re: /("(?:password|passwd|pwd|secret|client[_-]?secret|clientsecret|api[_-]?key|apikey|access[_-]?token|accesstoken|refresh[_-]?token|refreshtoken|private[_-]?key|secret[_-]?key)"\s*:\s*")([^"]*)(")/gi,
		replace: `$1${marker("field")}$3`,
	},
	// form-encoded password-like fields: password=…
	{
		kind: "field",
		re: /((?:^|[&\s"'])(?:password|passwd|pwd|secret|client[_-]?secret|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token)=)[^&\s"'<>)]+/gim,
		replace: `$1${marker("field")}`,
	},
	// provider API keys with well-known prefixes
	{
		kind: "api-key",
		re: /\b(?:sk-[A-Za-z0-9\-_]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})/g,
		replace: marker("api-key"),
	},
];

/**
 * Custom operator patterns: BC_REDACT_EXTRA is a JSON array of
 * {name, pattern} — applied after the built-ins. An invalid entry is skipped
 * (a redaction config error must never crash a tool call); the skip is
 * reported once per process. The compile is cached by the env value, so an
 * operator (or a test) changing the env takes effect on the next call.
 * @type {Array<{ name: string, re: RegExp }> | null}
 */
let customPatterns = null;
let customSource = "";
let customWarned = false;
function getCustomPatterns() {
	const raw = process.env.BC_REDACT_EXTRA ?? "";
	if (customPatterns !== null && raw === customSource) return customPatterns;
	customSource = raw;
	if (raw === "") {
		customPatterns = [];
		return customPatterns;
	}
	/** @type {Array<{ name: string, re: RegExp }>} */
	const compiled = [];
	try {
		const entries = JSON.parse(raw);
		if (Array.isArray(entries)) {
			for (const entry of entries) {
				if (
					entry === null ||
					typeof entry.name !== "string" ||
					typeof entry.pattern !== "string"
				) {
					continue;
				}
				try {
					compiled.push({
						name: entry.name.slice(0, 32),
						re: new RegExp(entry.pattern, "g"),
					});
				} catch {
					// an invalid pattern is skipped, not fatal
				}
			}
		}
	} catch {
		if (!customWarned) {
			customWarned = true;
			console.warn("[redact] BC_REDACT_EXTRA is not valid JSON — ignored");
		}
	}
	customPatterns = compiled;
	return customPatterns;
}

/**
 * @typedef {Object} RedactResult
 * @property {string} text
 * @property {string[]} kinds - which redaction kinds fired (deduped)
 */

/**
 * Redact secret shapes from free text. Never throws on input.
 * @param {string} text
 * @returns {RedactResult}
 */
export function redactText(text) {
	/** @type {Set<string>} */
	const kinds = new Set();
	let out = text;
	for (const pattern of TEXT_PATTERNS) {
		if (!pattern.re.test(out)) continue;
		pattern.re.lastIndex = 0;
		const before = out;
		out = out.replace(pattern.re, pattern.replace);
		if (out !== before) kinds.add(pattern.kind);
	}
	// PAN-like runs: 13–19 digits (optionally space/dash grouped), Luhn-checked
	const luhnRe = /\b(?:\d[ -]?){12,19}\b/g;
	if (luhnRe.test(out)) {
		luhnRe.lastIndex = 0;
		out = out.replace(luhnRe, (match) => {
			const digits = match.replace(/[ -]/g, "");
			if (digits.length >= 13 && luhnValid(digits)) {
				kinds.add("pan");
				return marker("pan");
			}
			return match;
		});
	}
	for (const custom of getCustomPatterns()) {
		custom.re.lastIndex = 0;
		if (!custom.re.test(out)) continue;
		custom.re.lastIndex = 0;
		const before = out;
		out = out.replace(custom.re, marker(custom.name));
		if (out !== before) kinds.add(custom.name);
	}
	return { text: out, kinds: [...kinds] };
}

/**
 * Mask credential header VALUES in an HTTP head (bytes in, bytes out). The
 * head's framing is preserved; the wire record is untouched (this is a view).
 * @param {Buffer} head
 * @returns {{ head: Buffer, redacted: boolean }}
 */
export function redactHead(head) {
	const text = head.toString("latin1");
	const eol = text.includes("\r\n") ? "\r\n" : "\n";
	const lines = text.split(eol);
	let redacted = false;
	const out = lines.map((line) => {
		const match = /^([^:]+):\s*(.*)$/.exec(line);
		if (match === null) return line;
		const name = match[1].trim().toLowerCase();
		if (!EGRESS_CREDENTIAL_HEADERS.has(name)) return line;
		if (match[2] === "") return line;
		redacted = true;
		return `${match[1]}: ${marker(name)}`;
	});
	return { head: Buffer.from(out.join(eol), "latin1"), redacted };
}

/**
 * Redact every string inside a nested value (objects/arrays recursed) — for
 * tool results whose shape the engine does not own (run_code).
 * @param {unknown} value
 * @param {Set<string>} [kinds] - collects which kinds fired
 * @returns {unknown}
 */
export function redactValue(value, kinds) {
	if (typeof value === "string") {
		const result = redactText(value);
		if (result.kinds.length > 0 && kinds !== undefined) {
			for (const kind of result.kinds) kinds.add(kind);
		}
		return result.text;
	}
	if (Array.isArray(value))
		return value.map((item) => redactValue(item, kinds));
	if (value !== null && typeof value === "object") {
		/** @type {Record<string, unknown>} */
		const out = {};
		for (const [key, item] of Object.entries(value)) {
			out[key] = redactValue(item, kinds);
		}
		return out;
	}
	return value;
}

/**
 * The leak check (Stage 7): DETECTS secret shapes without masking them. Used
 * on final export bytes — the content should already be redacted at source,
 * so any hit means a raw secret leaked past the pipeline and the export must
 * refuse. Matches inside a `[redacted:<kind>]` marker never count (the
 * markers themselves are expected in redacted content).
 * @param {string} text
 * @returns {Array<{ kind: string, sample: string }>} the hits (sample is the
 *   first 24 characters of the match, for the refusal message only)
 */
export function detectSecrets(text) {
	/** @type {Array<{ kind: string, sample: string }>} */
	const hits = [];
	/** @param {string} kind @param {RegExpExecArray} match */
	const record = (kind, match) => {
		// a match INSIDE an existing redaction marker is the marker itself —
		// check the full match, not a truncated sample
		if (/\[redacted:[a-z0-9._-]+\]/i.test(match[0])) return;
		hits.push({ kind, sample: match[0].slice(0, 24) });
	};
	for (const pattern of TEXT_PATTERNS) {
		pattern.re.lastIndex = 0;
		let match = pattern.re.exec(text);
		while (match !== null) {
			record(pattern.kind, match);
			if (!pattern.re.global) break;
			match = pattern.re.exec(text);
		}
		pattern.re.lastIndex = 0;
	}
	const luhnRe = /\b(?:\d[ -]?){12,19}\b/g;
	let luhnMatch = luhnRe.exec(text);
	while (luhnMatch !== null) {
		const digits = luhnMatch[0].replace(/[ -]/g, "");
		if (digits.length >= 13 && luhnValid(digits)) record("pan", luhnMatch);
		luhnMatch = luhnRe.exec(text);
	}
	for (const custom of getCustomPatterns()) {
		custom.re.lastIndex = 0;
		let match = custom.re.exec(text);
		while (match !== null) {
			record(custom.name, match);
			if (!custom.re.global) break;
			match = custom.re.exec(text);
		}
		custom.re.lastIndex = 0;
	}
	return hits;
}
