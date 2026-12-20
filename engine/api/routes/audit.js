// Audit verification routes (Phase 3 Stage 1.3, I-22).
//
// GET  /v1/audit/verify     — walk the hash chain and check the checkpoint;
//                             reports the FIRST broken/missing entry.
// POST /v1/audit/checkpoint — sign the chain head with the operator's
//                             Ed25519 key (BC_AUDIT_KEY_PATH) and anchor it
//                             outside the database (BC_AUDIT_ANCHOR_PATH).
// Both sit behind the ADR-27 auth hook (operator credential). The key and
// anchor paths are read per request so an operator can configure them
// without a restart; the agent cannot lift, sign or clear any of it — there
// is no MCP tool for this surface.
import { readFileSync } from "node:fs";
import {
	addAuditEntry,
	publicKeyOf,
	signAuditCheckpoint,
	verifyAudit,
} from "../../store/repo.js";

/** @param {import("fastify").FastifyInstance} app @param {import("./index.js").RouteDeps} deps */
export function registerAuditRoutes(app, deps) {
	const { opts } = deps;

	app.get("/v1/audit/verify", async () => {
		/** @type {string | undefined} */
		let publicKeyPem;
		const keyPath = process.env.BC_AUDIT_KEY_PATH;
		if (keyPath !== undefined) {
			try {
				// verify the anchor against the OPERATOR key, not the
				// (db-swappable) embedded one
				publicKeyPem = publicKeyOf(readFileSync(keyPath, "utf8"));
			} catch {
				publicKeyPem = undefined;
			}
		}
		return verifyAudit(opts.db, {
			...(process.env.BC_AUDIT_ANCHOR_PATH === undefined
				? {}
				: { anchorPath: process.env.BC_AUDIT_ANCHOR_PATH }),
			...(publicKeyPem === undefined ? {} : { publicKeyPem }),
		});
	});

	app.post("/v1/audit/checkpoint", async (_request, reply) => {
		const keyPath = process.env.BC_AUDIT_KEY_PATH;
		if (keyPath === undefined) {
			return reply.code(501).send({
				error: "audit-signing-key-not-configured",
				message:
					"set BC_AUDIT_KEY_PATH to the operator-held Ed25519 PEM key (and BC_AUDIT_ANCHOR_PATH to anchor outside the database)",
			});
		}
		/** @type {string} */
		let privateKeyPem;
		try {
			privateKeyPem = readFileSync(keyPath, "utf8");
		} catch {
			return reply.code(501).send({
				error: "audit-signing-key-unreadable",
				message: `BC_AUDIT_KEY_PATH points at ${keyPath}, which cannot be read`,
			});
		}
		try {
			const anchorPath = process.env.BC_AUDIT_ANCHOR_PATH;
			const checkpoint = signAuditCheckpoint(
				opts.db,
				privateKeyPem,
				anchorPath,
			);
			// the checkpointing action itself is audited — the entry lands
			// AFTER the signed head, which is exactly the legitimate case the
			// anchor tolerates (appends past a checkpoint)
			addAuditEntry(opts.db, {
				actor: "user",
				action: "audit-checkpoint",
				params: JSON.stringify({ seq: checkpoint.seq }),
				resultSummary: `chain head seq ${checkpoint.seq} signed and anchored${anchorPath === undefined ? " (database only)" : ""}`,
			});
			return {
				checkpoint: {
					seq: checkpoint.seq,
					entry_hash: checkpoint.entry_hash,
					created_ms: checkpoint.created_ms,
					signature: checkpoint.signature,
					anchored: anchorPath !== undefined,
				},
			};
		} catch (err) {
			return reply.code(500).send({
				error: "audit-checkpoint-failed",
				message: err instanceof Error ? err.message : String(err),
			});
		}
	});
}
