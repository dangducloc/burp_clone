// M11 guardrails (ADR-7): safety lives in the engine, not in prompts.
//
// These helpers are the enforcement points every write path must pass.
// They are pure (no I/O) so tests can exercise them directly, and the
// chat manager calls them right before any byte leaves the process:
//   1. the session must be in write mode (read-only is the default)
//   2. the session's write budget must not be spent
//   3. the sha256 of the bytes about to be sent must equal the hash the
//      user confirmed — the engine sends exactly what was shown, and
//      audit_log.confirmed_hash records it.
//
// Scope is NOT checked here: the shared sender (engine/pipeline/sender.js)
// already hard-blocks out-of-scope targets for agent-sourced traffic
// (ADR-9 tier 2) — a second check here would be a second source of truth.
import { createHash } from "node:crypto";

/** Error with an HTTP-mappable code, shaped like engine/chat's ChatError. */
export class GuardError extends Error {
	/**
	 * @param {string} code
	 * @param {string} message
	 */
	constructor(code, message) {
		super(message);
		this.code = code;
	}
}

/**
 * sha256 hex of the exact request bytes the confirmation screen displayed.
 * The engine re-derives this hash at send time and refuses to send when it
 * does not match the approved hash.
 * @param {Buffer} raw - the exact wire bytes (head + body)
 * @returns {string} hex digest
 */
export function hashConfirmedRequest(raw) {
	return createHash("sha256").update(raw).digest("hex");
}

/**
 * The single gate every chatbot write must pass. Throws GuardError on the
 * first violated rule; returns the confirmed hash on success.
 * @param {{
 *   mode: string,
 *   writeUsed: number,
 *   writeLimit: number,
 *   confirmedHash: string | null,
 *   presentedHash: string | null,
 * }} gate
 * @returns {string} the confirmed hash (store it in audit_log)
 */
export function assertWriteAllowed({
	mode,
	writeUsed,
	writeLimit,
	confirmedHash,
	presentedHash,
}) {
	if (mode !== "write") {
		throw new GuardError(
			"read-only-session",
			"this session is read-only — enable write mode before sending requests",
		);
	}
	if (!Number.isInteger(writeUsed) || !Number.isInteger(writeLimit)) {
		throw new GuardError(
			"write-budget-unknown",
			"the session's write budget is not recorded — refusing to send",
		);
	}
	if (writeUsed >= writeLimit) {
		throw new GuardError(
			"write-budget-exhausted",
			`write budget spent (${writeUsed}/${writeLimit} sends) — raise it or start a new session`,
		);
	}
	if (
		typeof confirmedHash !== "string" ||
		confirmedHash === "" ||
		confirmedHash !== presentedHash
	) {
		throw new GuardError(
			"confirmation-mismatch",
			"the bytes to send do not match the confirmed request — refusing to send",
		);
	}
	return confirmedHash;
}
