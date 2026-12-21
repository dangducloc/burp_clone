// Stable environment fingerprint (Stage 2.2 / invariant I-25): target and app
// identity, rule identity, role profile fingerprints and scope. Session
// metadata — wall time, run ids, contract/plan refs — is deliberately NOT an
// input, so a `fixed` verdict compares environments, not sessions.
import { canonicalSha256 } from "./canonical.js";

/**
 * @param {{
 *   target: { scheme: string, host: string, port: number },
 *   rule: { id: string, version: number },
 *   roleFingerprints?: string[],
 *   scope?: string,
 * }} input
 * @returns {string} lowercase hex SHA-256
 */
export function environmentFingerprint(input) {
	return canonicalSha256({
		role_fingerprints: [...(input.roleFingerprints ?? [])].sort(),
		rule_id: input.rule.id,
		rule_version: input.rule.version,
		scope: input.scope ?? "",
		target: `${input.target.scheme}://${input.target.host}:${input.target.port}`,
	});
}
