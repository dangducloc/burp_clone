// Dynamic-content normalization (Stage 2.2): CSRF tokens, timestamps, request
// ids and session values are replaced with placeholders BEFORE differential
// comparison, so a verdict compares mechanism signals, not server churn. Raw
// bytes are never modified — this runs on copies for hashing/compare only.
// All patterns are RE2-safe (ADR-11): no backrefs, no lookarounds.
import { createHash } from "node:crypto";

/** Hidden anti-CSRF inputs: <input type="hidden" name="csrf..." value="..."> */
const HIDDEN_INPUT = /<input\b[^>]{0,400}>/gi;
const NAME_TOKENISH = /(csrf|_token|token|nonce|state|authenticity)/i;
const VALUE_ATTR = /\bvalue\s*=\s*("([^"]*)"|'([^']*)')/i;

/** Date/identifier shapes that never carry mechanism meaning. */
const ISO_TS =
	/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})?/g;
const RFC1123_TS =
	/[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT/g;
const UNIX_TS = /\b1[56789]\d{8}\b|\b1[56789]\d{11}\b/g;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const LONG_HEX = /\b[0-9a-f]{16,}\b/gi;
const LONG_B64 = /\b[A-Za-z0-9+/_-]{28,}={0,2}\b/g;
const QUERY_TOKEN =
	/([?&](?:access_)?token|csrf[_-]?token|nonce|state|sig(?:nature)?=)[^&\s'"]{0,4}=([^&\s"']+)/gi;

/**
 * Normalizes credential/session shapes: `name=value` cookie pairs after a
 * Set-Cookie header and bearer-style token assignments.
 */
const SET_COOKIE = /(set-cookie:\s*[A-Za-z0-9_.-]+)=([^;\r\n]+)/gi;
const BEARERish =
	/((?:authorization|api[-_]?key|access[_-]token)["']?\s*[:=]\s*["']?)[A-Za-z0-9._-]{8,}/gi;

/**
 * @param {string} text response (or extracted) text
 * @returns {string} normalized text with dynamic content replaced by <dyn>
 */
export function normalizeEvidence(text) {
	let out = text;
	out = out.replace(HIDDEN_INPUT, (tag) => {
		const name = /(?:\bname\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+)))/i.exec(tag);
		const nameValue = name?.[2] ?? name?.[3] ?? name?.[4] ?? "";
		if (!NAME_TOKENISH.test(nameValue)) return tag;
		return tag.replace(VALUE_ATTR, (_m, _q, dq, sq) => {
			const keep = dq !== undefined ? '"' : sq !== undefined ? "'" : "";
			return `value=${keep}<dyn>${keep}`;
		});
	});
	out = out.replace(SET_COOKIE, (_m, prefix) => `${prefix}=<dyn>`);
	out = out.replace(BEARERish, (_m, prefix) => `${prefix}<dyn>`);
	out = out.replace(QUERY_TOKEN, (_m, prefix) => `${prefix}<dyn>`);
	out = out
		.replace(ISO_TS, "<dyn>")
		.replace(RFC1123_TS, "<dyn>")
		.replace(UNIX_TS, "<dyn>")
		.replace(UUID, "<dyn>")
		.replace(LONG_HEX, "<dyn>")
		.replace(LONG_B64, "<dyn>");
	return out;
}

/**
 * Normalized-evidence hash: stable across token rotation and clock drift,
 * different when the mechanism-relevant content differs.
 * @param {Buffer} resRaw raw response bytes
 */
export function normalizedEvidenceHash(resRaw) {
	const normalized = normalizeEvidence(resRaw.toString("latin1"));
	return createHash("sha256").update(normalized, "utf8").digest("hex");
}
