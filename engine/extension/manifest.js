// The extension manifest schema (`extension-manifest@1`), Phase 4.1.
//
// The manifest is the runtime authority (PLAN.phase4.md I-37): it declares
// which MCP tools the facade exposes, the network class every send charges,
// and the budgets the child process gets. Strict parsing — unknown fields
// are rejected so a manifest from a newer schema version never silently
// means less than it says.

import { z } from "zod";

export const EXTENSION_MANIFEST_SCHEMA = "extension-manifest@1";

export const EXTENSION_NETWORK_CLASSES = ["read", "write", "probe"];

/** Extension ids are short, lowercase, filesystem- and URL-safe. */
const ID_PATTERN = /^[a-z0-9][a-z0-9.-]{1,63}$/;

const SEMVER_PATTERN = /^\d+\.\d+\.\d+$/;

export const extensionManifestSchema = z
	.object({
		schema: z.literal(EXTENSION_MANIFEST_SCHEMA),
		id: z.string().regex(ID_PATTERN),
		name: z.string().min(1).max(80),
		version: z.string().regex(SEMVER_PATTERN),
		// one file inside the bundle, relative, no traversal
		entry: z
			.string()
			.max(120)
			.refine((v) => !v.includes(".."), "entry must not traverse paths")
			.refine(
				(v) => !v.startsWith("/") && !/^[A-Za-z]:/.test(v),
				"entry must be a relative path",
			),
		capabilities: z.object({
			// explicit allowlist; an empty list means compute-only
			tools: z.array(z.string().min(1).max(64)).max(32),
			network_class: z.enum(["read", "write", "probe"]),
		}),
		budgets: z.object({
			wall_clock_ms: z.number().int().min(1000).max(120000),
			max_tool_calls: z.number().int().min(1).max(1000),
			max_sends: z.number().int().min(0).max(1000),
			max_output_bytes: z.number().int().min(1024).max(1048576),
		}),
	})
	.strict();

/**
 * @typedef {z.infer<typeof extensionManifestSchema>} ExtensionManifest
 */

/**
 * Validates an untyped value as `extension-manifest@1`.
 * @param {unknown} value
 * @returns {{ ok: true, manifest: ExtensionManifest } | { ok: false, errors: string[] }}
 */
export function validateExtensionManifest(value) {
	const parsed = extensionManifestSchema.safeParse(value);
	if (parsed.success) return { ok: true, manifest: parsed.data };
	return {
		ok: false,
		errors: parsed.error.issues.map(
			(issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`,
		),
	};
}
