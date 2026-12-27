// Extension registry public API (Phase 4.1): manifest schema, bundle
// signing/verification, and the operator-gated registry mutations.
export {
	EXTENSION_MANIFEST_SCHEMA,
	EXTENSION_NETWORK_CLASSES,
	extensionManifestSchema,
	validateExtensionManifest,
} from "./manifest.js";
export {
	countExtensions,
	disableExtension,
	enableExtension,
	getExtension,
	installExtensionFromBundle,
	listExtensions,
	removeExtension,
} from "./registry.js";
export {
	extensionRunMetadata,
	getExtensionRun,
	listExtensionRuns,
	recordExtensionRun,
} from "./runs.js";
export { extensionManifestView, serializeExtension } from "./serialize.js";
export {
	buildExtensionSignature,
	bundleHash,
	computeFileHashes,
	EXTENSION_BUNDLE_KIND,
	EXTENSION_MANIFEST_NAME,
	EXTENSION_SIGNATURE_NAME,
	readBundleFiles,
	verifyExtensionBundle,
	writeExtensionBundle,
} from "./signing.js";
