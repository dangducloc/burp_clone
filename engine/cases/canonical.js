// Canonical JSON for hashes (Stage 2): recursively key-sorted, UTF-8,
// lowercase hex SHA-256. POC template hashes and environment fingerprints
// share this form so hashes stay stable across restarts and key order.
import { createHash } from "node:crypto";

/** @param {unknown} value @returns {unknown} */
function sortValue(value) {
	if (Array.isArray(value)) return value.map(sortValue);
	if (value !== null && typeof value === "object") {
		const source = /** @type {Record<string, unknown>} */ (value);
		/** @type {Record<string, unknown>} */
		const out = {};
		for (const key of Object.keys(source).sort())
			out[key] = sortValue(source[key]);
		return out;
	}
	return value;
}

/** @param {unknown} value */
export function canonicalJson(value) {
	return JSON.stringify(sortValue(value));
}

/** @param {unknown} value */
export function canonicalSha256(value) {
	return createHash("sha256")
		.update(canonicalJson(value), "utf8")
		.digest("hex");
}
