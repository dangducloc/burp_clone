// Metadata-only serialization shared by the REST surface and the MCP read
// tools: no bundle paths, no entry paths, no code — id/version/capability
// shape plus the integrity hashes (PLAN.phase4.md Stage 4.1.2). The full
// manifest (with its entry path) is the `get_extension_manifest` view.
import { validateExtensionManifest } from "./manifest.js";

/**
 * @param {import("./registry.js").ExtensionRow} row
 * @returns {Record<string, unknown>}
 */
export function serializeExtension(row) {
	/** @type {unknown} */
	let manifest = null;
	try {
		manifest = JSON.parse(row.manifest_json);
	} catch {
		manifest = null;
	}
	const parsed = validateExtensionManifest(manifest);
	const capabilities = parsed.ok ? parsed.manifest.capabilities : null;
	const budgets = parsed.ok ? parsed.manifest.budgets : null;
	return {
		id: row.id,
		name: row.name,
		version: row.version,
		enabled: row.enabled === 1,
		signature_status: row.signature_status,
		key_fingerprint: row.key_fingerprint,
		tools: capabilities === null ? [] : [...capabilities.tools],
		network_class: capabilities === null ? null : capabilities.network_class,
		budgets,
		manifest_hash: row.manifest_hash,
		bundle_hash: row.bundle_hash,
		installed_ms: row.installed_ms,
		installed_by: row.installed_by,
		note: row.note,
	};
}

/**
 * The full manifest document for `get_extension_manifest` — the operator
 * already sees this in the bundle; the agent reads it to plan capability use.
 * @param {import("./registry.js").ExtensionRow} row
 * @returns {Record<string, unknown>}
 */
export function extensionManifestView(row) {
	/** @type {unknown} */
	let manifest = null;
	try {
		manifest = JSON.parse(row.manifest_json);
	} catch {
		manifest = null;
	}
	return {
		extension_id: row.id,
		version: row.version,
		enabled: row.enabled === 1,
		signature_status: row.signature_status,
		key_fingerprint: row.key_fingerprint,
		manifest,
		manifest_hash: row.manifest_hash,
		bundle_hash: row.bundle_hash,
	};
}
