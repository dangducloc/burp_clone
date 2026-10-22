import fastifyWebsocket from "@fastify/websocket";
import Fastify from "fastify";
import { z } from "zod";
import { importHar } from "../import/har.js";
import { isValidRegex } from "../pipeline/scope.js";
import { bus } from "../store/bus.js";
import {
	addScopeRule,
	countFlows,
	deleteFlows,
	deleteScopeRule,
	getFlow,
	getFlowBody,
	listAuditEntries,
	listConnEvents,
	listFlows,
	listScopeRules,
	searchFlows,
	setScopeRuleEnabled,
	updateFlowAnnotations,
} from "../store/repo.js";

/** Only the shape the import consumes is validated; entries are lenient. */
const HAR_SCHEMA = z.object({
	log: z.object({
		entries: z.array(z.unknown()),
	}),
});

const LIST_QUERY = z.object({
	limit: z.coerce.number().int().min(1).max(10000).default(100),
	offset: z.coerce.number().int().min(0).default(0),
	source: z
		.enum(["proxy", "repeater", "intruder", "agent", "browser", "import"])
		.optional(),
	host: z.string().min(1).max(253).optional(),
	in_scope: z
		.enum(["0", "1"])
		.transform((v) => v === "1")
		.optional(),
	q: z.string().min(1).max(256).optional(),
});

const ANNOTATIONS = z
	.object({
		tags: z.array(z.string().max(64)).max(32).optional(),
		notes: z.string().max(65536).optional(),
		in_scope: z.boolean().optional(),
	})
	.strict();

const SCOPE_INPUT = z.object({
	kind: z.enum(["include", "exclude"]),
	host_regex: z.string().min(1).max(512).refine(isValidRegex, {
		message: "host_regex is not a valid regular expression",
	}),
	path_regex: z
		.string()
		.max(512)
		.refine(isValidRegex, {
			message: "path_regex is not a valid regular expression",
		})
		.optional(),
	note: z.string().max(512).optional(),
});

const SCOPE_PATCH = z.object({
	enabled: z.boolean(),
});

const DELETE_FLOWS = z.object({
	ids: z.array(z.number().int().positive()).min(1).max(10000),
});

const BROWSER_OPEN = z.object({
	url: z.url().max(2048).optional(),
});

const BODY_QUERY = z.object({
	side: z.enum(["req", "res"]).default("res"),
});

/** Default POST body cap — a full Juice Shop session export fits below it. */
const DEFAULT_BODY_LIMIT = 64 * 1024 * 1024;

/**
 * Strips wire bytes from a row for JSON; heads come back base64-encoded only
 * when asked for (they can still be tens of KB each).
 * @param {import("../store/repo.js").FlowRow} row
 * @param {{ includeHeads?: boolean }} [opts]
 */
function serializeFlow(row, opts = {}) {
	const { req_head, req_body, res_head, res_body, ...meta } = row;
	/** @type {Record<string, unknown>} */
	const out = { ...meta };
	if (opts.includeHeads) {
		out.req_head_b64 = req_head.toString("base64");
		out.res_head_b64 = res_head === null ? null : res_head.toString("base64");
	}
	return out;
}

/**
 * @typedef {Object} ApiAppOptions
 * @property {import("better-sqlite3").Database} db
 * @property {import("../store/blobs.js").BlobStore | null | undefined} [blobStore]
 * @property {number} [bodyLimit]
 * @property {{ open: (url?: string) => Promise<{ pid: number, profileDir: string }> }} [browser]
 *   provided by embedders (bc serve) so the UI's Open Browser button works;
 *   without it the endpoint answers 501
 */

/**
 * Engine REST API (Fastify), versioned under /v1, plus the WebSocket /events
 * stream fed by the in-process store bus (proxy + HAR import emit into it).
 *
 * M4 scope: flows CRUD-ish (list/get/body/delete/annotations), scope rules,
 * audit, conn events, search. Intercept/repeater/intruder endpoints arrive
 * with M5/M9; AI tool schemas derive from these zod definitions (ADR-4).
 * @param {ApiAppOptions} opts
 * @returns {import("fastify").FastifyInstance}
 */
export function createApiApp(opts) {
	const app = Fastify({ bodyLimit: opts.bodyLimit ?? DEFAULT_BODY_LIMIT });
	// The websocket plugin's onRoute hook only sees routes registered after it
	// boots (avvio order) — so every route below lives inside this nested
	// plugin. Routes registered directly on `app` would silently miss the
	// websocket:true transformation.
	app.register(fastifyWebsocket, { options: { maxPayload: 1024 * 1024 } });
	app.register(async function routes(_fastify) {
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

		app.get("/v1/flows", async (request, reply) => {
			const parsed = LIST_QUERY.safeParse(request.query);
			if (!parsed.success) {
				return reply
					.code(400)
					.send({ error: "invalid-query", message: parsed.error.message });
			}
			const { q, limit, offset, source, host, in_scope } = parsed.data;
			if (q !== undefined) {
				const flows = searchFlows(opts.db, q, { limit, offset });
				return {
					flows: flows.map((f) => serializeFlow(f)),
					total: flows.length,
				};
			}
			const filters = {
				limit,
				offset,
				...(source !== undefined ? { source } : {}),
				...(host !== undefined ? { host } : {}),
				...(in_scope !== undefined ? { inScope: in_scope } : {}),
			};
			const flows = listFlows(opts.db, filters);
			return {
				flows: flows.map((f) => serializeFlow(f)),
				total: countFlows(opts.db, filters),
			};
		});

		app.get("/v1/flows/:id", async (request, reply) => {
			const id = Number(/** @type {any} */ (request.params).id);
			if (!Number.isInteger(id) || id <= 0) {
				return reply.code(400).send({ error: "invalid-id" });
			}
			const flow = getFlow(opts.db, id);
			if (flow === undefined) {
				return reply.code(404).send({ error: "not-found" });
			}
			return { flow: serializeFlow(flow, { includeHeads: true }) };
		});

		app.get("/v1/flows/:id/body", async (request, reply) => {
			const id = Number(/** @type {any} */ (request.params).id);
			const parsed = BODY_QUERY.safeParse(request.query);
			if (!Number.isInteger(id) || id <= 0 || !parsed.success) {
				return reply.code(400).send({ error: "invalid-request" });
			}
			const body = getFlowBody(
				opts.db,
				opts.blobStore ?? null,
				id,
				parsed.data.side,
			);
			if (body === null) {
				return reply.code(404).send({ error: "not-found" });
			}
			return reply
				.code(200)
				.header("content-type", "application/octet-stream")
				.send(body);
		});

		app.delete("/v1/flows", async (request, reply) => {
			const parsed = DELETE_FLOWS.safeParse(request.body);
			if (!parsed.success) {
				return reply
					.code(400)
					.send({ error: "invalid-ids", message: parsed.error.message });
			}
			const deleted = deleteFlows(opts.db, parsed.data.ids);
			return { deleted };
		});

		app.patch("/v1/flows/:id", async (request, reply) => {
			const id = Number(/** @type {any} */ (request.params).id);
			const parsed = ANNOTATIONS.safeParse(request.body);
			if (!Number.isInteger(id) || id <= 0 || !parsed.success) {
				return reply
					.code(400)
					.send({ error: "invalid-request", message: parsed.error?.message });
			}
			const updated = updateFlowAnnotations(opts.db, id, {
				...(parsed.data.tags !== undefined ? { tags: parsed.data.tags } : {}),
				...(parsed.data.notes !== undefined
					? { notes: parsed.data.notes }
					: {}),
				...(parsed.data.in_scope !== undefined
					? { inScope: parsed.data.in_scope }
					: {}),
			});
			if (updated === undefined) {
				return reply.code(404).send({ error: "not-found" });
			}
			return { flow: serializeFlow(updated) };
		});

		app.get("/v1/scope", async () => ({ rules: listScopeRules(opts.db) }));

		app.post("/v1/scope", async (request, reply) => {
			const parsed = SCOPE_INPUT.safeParse(request.body);
			if (!parsed.success) {
				return reply
					.code(400)
					.send({ error: "invalid-scope", message: parsed.error.message });
			}
			const id = addScopeRule(opts.db, {
				kind: parsed.data.kind,
				hostRegex: parsed.data.host_regex,
				pathRegex: parsed.data.path_regex,
				note: parsed.data.note,
			});
			return reply.code(201).send({ id });
		});

		app.patch("/v1/scope/:id", async (request, reply) => {
			const id = Number(/** @type {any} */ (request.params).id);
			const parsed = SCOPE_PATCH.safeParse(request.body);
			if (!Number.isInteger(id) || id <= 0 || !parsed.success) {
				return reply.code(400).send({ error: "invalid-request" });
			}
			const ok = setScopeRuleEnabled(opts.db, id, parsed.data.enabled);
			if (!ok) return reply.code(404).send({ error: "not-found" });
			return { id, enabled: parsed.data.enabled };
		});

		app.delete("/v1/scope/:id", async (request, reply) => {
			const id = Number(/** @type {any} */ (request.params).id);
			if (!Number.isInteger(id) || id <= 0) {
				return reply.code(400).send({ error: "invalid-id" });
			}
			const ok = deleteScopeRule(opts.db, id);
			if (!ok) return reply.code(404).send({ error: "not-found" });
			return { deleted: 1 };
		});

		app.get("/v1/audit", async (request) => {
			const parsed = z
				.object({
					limit: z.coerce.number().int().min(1).max(1000).default(100),
				})
				.safeParse(request.query);
			const limit = parsed.success ? parsed.data.limit : 100;
			return { entries: listAuditEntries(opts.db, limit) };
		});

		app.get("/v1/conn-events", async (request) => {
			const parsed = z
				.object({
					limit: z.coerce.number().int().min(1).max(1000).default(100),
					offset: z.coerce.number().int().min(0).default(0),
				})
				.safeParse(request.query);
			const { limit, offset } = parsed.success
				? parsed.data
				: { limit: 100, offset: 0 };
			return { events: listConnEvents(opts.db, { limit, offset }) };
		});

		app.post("/v1/browser/open", async (request, reply) => {
			if (!opts.browser) {
				return reply.code(501).send({ error: "browser-not-configured" });
			}
			const parsed = BROWSER_OPEN.safeParse(request.body ?? {});
			if (!parsed.success) {
				return reply.code(400).send({ error: "invalid-request" });
			}
			const result = await opts.browser.open(parsed.data.url);
			return reply.code(200).send(result);
		});

		app.get("/v1/events", { websocket: true }, (socket) => {
			/** @param {unknown} payload */
			const forward = (payload) => {
				if (socket.readyState === 1) socket.send(JSON.stringify(payload));
			};
			socket.send(JSON.stringify({ type: "hello" }));
			bus.on("flow", (payload) => forward({ type: "flow", ...payload }));
			bus.on("conn_event", (payload) =>
				forward({ type: "conn_event", ...payload }),
			);
		});
	});

	return app;
}
