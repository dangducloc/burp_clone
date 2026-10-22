import Fastify from "fastify";
import { z } from "zod";
import { importHar } from "../import/har.js";

/** Only the shape the import consumes is validated; entries are lenient. */
const HAR_SCHEMA = z.object({
	log: z.object({
		entries: z.array(z.unknown()),
	}),
});

/** Default POST body cap — a full Juice Shop session export fits below it. */
const DEFAULT_BODY_LIMIT = 64 * 1024 * 1024;

/**
 * @typedef {Object} ApiAppOptions
 * @property {import("better-sqlite3").Database} db
 * @property {import("../store/blobs.js").BlobStore | null | undefined} [blobStore]
 * @property {number} [bodyLimit]
 */

/**
 * Engine REST API (Fastify), versioned under /v1. M2b ships only the HAR
 * import endpoint; M4 extends this app with the full flow API (ADR-4: zod
 * here is the single schema source — request validation now, OpenAPI and AI
 * tool schemas from the same definitions later).
 * @param {ApiAppOptions} opts
 * @returns {import("fastify").FastifyInstance}
 */
export function createApiApp(opts) {
	const app = Fastify({ bodyLimit: opts.bodyLimit ?? DEFAULT_BODY_LIMIT });

	app.post("/v1/import", async (request, reply) => {
		const parsed = HAR_SCHEMA.safeParse(request.body);
		if (!parsed.success) {
			return reply.code(400).send({
				error: "invalid-har",
				message: "body must be a HAR JSON object with a log.entries array",
			});
		}
		const summary = importHar(opts.db, opts.blobStore ?? null, request.body);
		return reply.code(200).send(summary);
	});

	return app;
}
