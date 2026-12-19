// Typed failure causes (Phase 3 Stage 0.4, I-16): every failed exchange —
// flow or connection-level conn_event — carries a cause next to its
// lifecycle state. `unknown` is an allowed fallback; an empty reason is not.
//
// Precedence, from strongest to weakest:
//   1. terminal reasons this engine throws itself ("upstream-closed-early",
//      "response-too-large", "upstream-timeout") — they describe exactly what
//      happened on the wire;
//   2. the Node OS error code (err.code);
//   3. message regexes (TLS cert names, "getaddrinfo", ...);
//   4. `unknown`.

/** Every failure cause the engine can put on a flow or conn_event. */
export const FAILURE_CAUSES = /** @type {const} */ ([
	"dns",
	"connect-refused",
	"tls-handshake",
	"tls-verify",
	"reset",
	"timeout",
	"proxy-auth",
	"oversize",
	"malformed",
	"upstream-closed-early",
	"unknown",
]);

/** @typedef {(typeof FAILURE_CAUSES)[number]} FailureCause */

/** OS error codes → causes (step 2 of the precedence). */
const OS_CODE_CAUSES = {
	ENOTFOUND: "dns",
	EAI_AGAIN: "dns",
	EAI_NONAME: "dns",
	ECONNREFUSED: "connect-refused",
	ECONNRESET: "reset",
	EPIPE: "reset",
	ETIMEDOUT: "timeout",
	ESOCKETTIMEDOUT: "timeout",
	ECONNABORTED: "timeout",
	EPROTO: "tls-handshake",
	EHOSTUNREACH: "unknown",
	ENETUNREACH: "unknown",
};

/** Cert-error codes → tls-verify (checked before the generic EPROTO bucket). */
const TLS_VERIFY_CODES = new Set([
	"CERT_HAS_EXPIRED",
	"CERT_NOT_YET_VALID",
	"DEPTH_ZERO_SELF_SIGNED_CERT",
	"SELF_SIGNED_CERT_IN_CHAIN",
	"UNABLE_TO_VERIFY_LEAF_SIGNATURE",
	"UNABLE_TO_GET_ISSUER_CERT",
	"UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
	"ERR_TLS_CERT_ALTNAME_INVALID",
	"ERR_SSL_CA_MD_TOO_WEAK",
	"ERR_SSL_SIGNATURE_ALGORITHMS_MISMATCH",
]);

/**
 * The one suggested action per cause — shown next to the failure in the UI
 * and the MCP read tools.
 * @param {FailureCause} cause
 * @returns {string}
 */
export function suggestedActionFor(cause) {
	switch (cause) {
		case "dns":
			return "Check the hostname and DNS resolution; confirm the target exists.";
		case "connect-refused":
			return "Confirm a service is listening on the target host:port.";
		case "tls-handshake":
			return "Inspect TLS versions/ciphers; consider no-MITM passthrough for this host.";
		case "tls-verify":
			return "Review the certificate chain; trust the CA only if this is intended.";
		case "reset":
			return "The peer reset the connection — check for a WAF, rate limit or keep-alive limit.";
		case "timeout":
			return "Raise the timeout or check network reachability of the target.";
		case "proxy-auth":
			return "Provide the proxy credentials this hop requires.";
		case "oversize":
			return "Raise the response byte cap if the full body is needed.";
		case "malformed":
			return "Inspect the raw bytes — the message did not parse as HTTP.";
		case "upstream-closed-early":
			return "The upstream closed before a complete response — retry or check the server logs.";
		default:
			return "Inspect the error detail and conn_event timeline, then retry.";
	}
}

/**
 * Classifies a failure into a typed cause. `aborted` exchanges keep a null
 * cause — abort is a lifecycle state, not a transport failure.
 * @param {Error | string} err
 * @returns {FailureCause}
 */
export function classifyFailure(err) {
	const message = err instanceof Error ? err.message : String(err);
	const maybeCoded = /** @type {{ code?: unknown }} */ (
		/** @type {unknown} */ (err)
	);
	const code = maybeCoded.code ?? "";
	// 1. terminal reasons the engine throws itself
	if (message === "upstream-closed-early" || message === "response-too-large") {
		return message === "response-too-large" ? "oversize" : message;
	}
	if (message === "upstream-timeout") return "timeout";
	// 2. OS / OpenSSL error codes
	if (typeof code === "string" && TLS_VERIFY_CODES.has(code)) {
		return "tls-verify";
	}
	if (typeof code === "string" && code in OS_CODE_CAUSES) {
		return /** @type {FailureCause} */ (
			OS_CODE_CAUSES[/** @type {keyof typeof OS_CODE_CAUSES} */ (code)]
		);
	}
	// 3. message regexes (conn_event detail strings, wrapped errors)
	if (/certificate|self[- ]signed|expired|altname|signature/i.test(message)) {
		return "tls-verify";
	}
	if (/handshake|\bssl\b|\btls\b|wrong version|EPROTO/i.test(message)) {
		return "tls-handshake";
	}
	if (/getaddrinfo|ENOTFOUND|EAI_AGAIN|lookup/i.test(message)) {
		return "dns";
	}
	if (/ECONNREFUSED|refused/i.test(message)) {
		return "connect-refused";
	}
	if (/ECONNRESET|EPIPE|socket hang up|reset by peer/i.test(message)) {
		return "reset";
	}
	if (/timed? ?out|ETIMEDOUT/i.test(message)) {
		return "timeout";
	}
	if (/too large|response-too-large/i.test(message)) {
		return "oversize";
	}
	if (/malformed|missing-target|framing|parse/i.test(message)) {
		return "malformed";
	}
	if (/upstream-closed-early|closed before|closed early/i.test(message)) {
		return "upstream-closed-early";
	}
	if (/proxy[- ]auth|407/i.test(message)) {
		return "proxy-auth";
	}
	return "unknown";
}
