// Extension registry routes (Phase 4.1 Stage 4.1.1).
//
// The operator surface for the extension registry: list/install/enable/
// disable/remove. Behind the ADR-27 auth hook like every /v1 route, and
// there is deliberately NO MCP tool for any mutation — the registry is
// operator state (PLAN.phase4.md I-35). Install reads a local bundle path
// (the product is local-first) and never performs a network fetch; every
// mutation and every refusal lands in the audit chain.
import { z } from "zod";
import {
	disableExtension,
	enableExtension,
	getExtension,
	installExtensionFromBundle,
	listExtensions,
	removeExtension,
} from "../../extension/index.js";
import { addAuditEntry } from "../../store/repo.js";

const EXTENSION_INSTALL = z.object({
	// a local bundle directory produced by writeExtensionBundle/packaging
	bundle_path: z.string().min(1).max(1024),
	allow_unsigned: z.boolean().optional(),
	note: z.string().max(500).optional(),
});

/**
 * @param {import("../../extension/registry.js").ExtensionRow} row
 */
function serializeExtension(row) {
	/** @type {Record<string, unknown> | null} */
	let manifest = null;
	try {
		manifest = JSON.parse(row.manifest_json);
	} catch {
		manifest = null;
	}
	const capabilities = /** @type {{ capabilities?: any, budgets?: any }} */ (
		manifest
	);
	return {
		id: row.id,
		name: row.name,
		version: row.version,
		enabled: row.enabled === 1,
		signature_status: row.signature_status,
		key_fingerprint: row.key_fingerprint,
		tools: capabilities?.capabilities?.tools ?? [],
		network_class: capabilities?.capabilities?.network_class ?? null,
		budgets: capabilities?.budgets ?? null,
		manifest_hash: row.manifest_hash,
		bundle_hash: row.bundle_hash,
		installed_ms: row.installed_ms,
		installed_by: row.installed_by,
		note: row.note,
	};
}

/**
 * Registry mutations throw plain Errors whose message starts with a typed
 * refusal code; map them to one response shape.
 * @param {unknown} err
 * @param {import("fastify").FastifyReply} reply
 */
function extensionError(err, reply) {
	const message = err instanceof Error ? err.message : String(err);
	const code = message.split(":")[0] || "extension-error";
	return reply.code(400).send({ error: code, message });
}

/** @param {import("fastify").FastifyInstance} app @param {import("./index.js").RouteDeps} deps */
export function registerExtensionRoutes(app, deps) {
	const { opts } = deps;

	app.get("/v1/extensions", async () => ({
		extensions: listExtensions(opts.db).map((row) => serializeExtension(row)),
	}));

	app.post("/v1/extensions/install", async (request, reply) => {
		const parsed = EXTENSION_INSTALL.safeParse(request.body);
		if (!parsed.success) {
			return reply.code(400).send({
				error: "invalid-request",
				message: parsed.error.message,
			});
		}
		try {
			const row = installExtensionFromBundle(opts.db, {
				bundleDir: parsed.data.bundle_path,
				extensionsDir: opts.extensionsDir ?? "data/extensions",
				installedBy: "operator",
				...(parsed.data.note === undefined ? {} : { note: parsed.data.note }),
				allowUnsigned: parsed.data.allow_unsigned === true,
			});
			addAuditEntry(opts.db, {
				actor: "user",
				action: "extension-install",
				params: JSON.stringify({
					id: row.id,
					version: row.version,
					signature_status: row.signature_status,
					allow_unsigned: parsed.data.allow_unsigned === true,
					bundle_hash: row.bundle_hash,
				}),
				resultSummary:
					row.signature_status === "verified"
						? `extension ${row.id}@${row.version} installed (signed)`
						: `extension ${row.id}@${row.version} installed UNSIGNED (operator override)`,
			});
			return { extension: serializeExtension(row) };
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			if (message.startsWith("extension-install-refused:")) {
				return extensionError(err, reply);
			}
			throw err;
		}
	});

	app.post("/v1/extensions/:id/enable", async (request, reply) => {
		const id = /** @type {{ params: { id: string } }} */ (request).params.id;
		if (getExtension(opts.db, id) === undefined) {
			return reply.code(404).send({ error: "unknown-extension" });
		}
		try {
			const row = enableExtension(opts.db, id);
			addAuditEntry(opts.db, {
				actor: "user",
				action: "extension-enable",
				params: JSON.stringify({ id: row.id, version: row.version }),
				resultSummary: `extension ${row.id}@${row.version} enabled`,
			});
			return { extension: serializeExtension(row) };
		} catch (err) {
			if (
				err instanceof Error &&
				err.message.startsWith("extension-enable-refused:")
			) {
				return extensionError(err, reply);
			}
			throw err;
		}
	});

	app.post("/v1/extensions/:id/disable", async (request, reply) => {
		const id = /** @type {{ params: { id: string } }} */ (request).params.id;
		if (getExtension(opts.db, id) === undefined) {
			return reply.code(404).send({ error: "unknown-extension" });
		}
		const row = disableExtension(opts.db, id);
		addAuditEntry(opts.db, {
			actor: "user",
			action: "extension-disable",
			params: JSON.stringify({ id: row.id, version: row.version }),
			resultSummary: `extension ${row.id}@${row.version} disabled`,
		});
		return { extension: serializeExtension(row) };
	});

	app.delete("/v1/extensions/:id", async (request, reply) => {
		const id = /** @type {{ params: { id: string } }} */ (request).params.id;
		if (getExtension(opts.db, id) === undefined) {
			return reply.code(404).send({ error: "unknown-extension" });
		}
		removeExtension(opts.db, {
			id,
			extensionsDir: opts.extensionsDir ?? "data/extensions",
		});
		addAuditEntry(opts.db, {
			actor: "user",
			action: "extension-remove",
			params: JSON.stringify({ id }),
			resultSummary: `extension ${id} removed`,
		});
		return { removed: true, id };
	});
}
