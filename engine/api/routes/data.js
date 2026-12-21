// Engine API routes: data. Split out of rest.js so no file crosses the
// 400-line rule. Registered by createApiApp with the shared deps object.
import { writeFileSync } from "node:fs";
import { z } from "zod";
import { invalidateAfterFlowDeletion } from "../../cases/verdict.js";
import { decodedBody } from "../../http/flow_view.js";
import { importHar } from "../../import/har.js";
import { matchScope } from "../../pipeline/scope.js";
import {
	mergeProjectSnapshot,
	removeTempFile,
	tempSnapshotPath,
} from "../../project/snapshot.js";
import { buildPreview, flowBaseUrl, PREVIEW_CSP } from "../../render/index.js";
import { emitFlowEvent } from "../../store/bus.js";
import {
	addAuditEntry,
	addScopeRule,
	clearFlows,
	countFlowSummaries,
	countFlowTrailers,
	countSearchFlows,
	countWsMessages,
	deleteFlows,
	deleteScopeRule,
	getFlow,
	getFlowBody,
	listAuditEntries,
	listConnEvents,
	listFlowSummaries,
	listFlows,
	listFlowTrailers,
	listScopeRules,
	listWsMessages,
	searchFlowSummaries,
	setScopeRuleEnabled,
	updateFlowAnnotations,
} from "../../store/repo.js";
import {
	ANNOTATIONS,
	BODY_QUERY,
	DELETE_FLOWS,
	HAR_SCHEMA,
	LIST_QUERY,
	SCOPE_INPUT,
	SCOPE_PATCH,
	WS_MESSAGES_QUERY,
} from "../rest_schemas.js";
import { serializeFlow, serializeWsMessage } from "../rest_serialize.js";

/**
 * @param {import("fastify").FastifyInstance} app
 * @param {import("./index.js").RouteDeps} deps
 */
export function registerDataRoutes(app, deps) {
	const { opts } = deps;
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

	// project snapshot upload: merges the uploaded file's flows into the
	// live project (nothing is deleted). The body is the raw snapshot
	// (application/octet-stream) — up to the API body limit.
	app.post("/v1/project/import", async (request, reply) => {
		const body = request.body;
		if (!Buffer.isBuffer(body) || body.length === 0) {
			return reply.code(400).send({
				error: "invalid-request",
				message: "body must be the raw project snapshot file",
			});
		}
		if (opts.blobStore === undefined || opts.blobStore === null) {
			return reply.code(503).send({ error: "no-blob-store" });
		}
		const tempPath = tempSnapshotPath(
			opts.tempDir ?? opts.blobStore.dir,
			`import-${Date.now()}.sqlite`,
		);
		writeFileSync(tempPath, body);
		try {
			const stats = mergeProjectSnapshot(opts.db, opts.blobStore.dir, tempPath);
			addAuditEntry(opts.db, {
				actor: "user",
				action: "project-import",
				params: JSON.stringify(stats),
				resultSummary: `merged ${stats.flows} flow(s) from an uploaded snapshot`,
			});
			// one nudge is enough — the UI refetches the whole list
			emitFlowEvent({ kind: "new", id: 0 });
			return reply.code(200).send(stats);
		} catch (err) {
			return reply.code(400).send({
				error: "invalid-snapshot",
				message: err instanceof Error ? err.message : String(err),
			});
		} finally {
			removeTempFile(tempPath);
		}
	});

	app.get("/v1/flows", async (request, reply) => {
		const parsed = LIST_QUERY.safeParse(request.query);
		if (!parsed.success) {
			return reply
				.code(400)
				.send({ error: "invalid-query", message: parsed.error.message });
		}
		const {
			q,
			limit,
			offset,
			source,
			host,
			target,
			in_scope,
			before_ts,
			before_id,
		} = parsed.data;
		if (q !== undefined) {
			return {
				flows: searchFlowSummaries(opts.db, q, { limit, offset }),
				total: countSearchFlows(opts.db, q),
			};
		}
		const filters = {
			limit,
			offset,
			...(source !== undefined ? { source } : {}),
			...(host !== undefined ? { host } : {}),
			...(target !== undefined ? { target } : {}),
			...(in_scope !== undefined ? { inScope: in_scope } : {}),
			...(before_ts !== undefined && before_id !== undefined
				? { beforeTs: before_ts, beforeId: before_id }
				: {}),
		};
		return {
			flows: listFlowSummaries(opts.db, filters),
			total: countFlowSummaries(opts.db, filters),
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
		return {
			flow: serializeFlow(flow, { includeHeads: true }),
			ws_count: countWsMessages(opts.db, id),
			trailer_count: countFlowTrailers(opts.db, id),
		};
	});

	// The WebSocket messages of an upgraded flow (backlog: WS history).
	// Empty for every other flow, so the UI can call it unconditionally.
	app.get("/v1/flows/:id/ws", async (request, reply) => {
		const id = Number(/** @type {any} */ (request.params).id);
		const parsed = WS_MESSAGES_QUERY.safeParse(request.query);
		if (!Number.isInteger(id) || id <= 0 || !parsed.success) {
			return reply.code(400).send({ error: "invalid-request" });
		}
		if (getFlow(opts.db, id) === undefined) {
			return reply.code(404).send({ error: "not-found" });
		}
		return {
			messages: listWsMessages(opts.db, id, {
				limit: parsed.data.limit,
				offset: parsed.data.offset,
			}).map(serializeWsMessage),
			total: countWsMessages(opts.db, id),
		};
	});

	// The trailer blocks of one exchange (HTTP/2 stage 2). Empty for every
	// other flow, so the UI can call it unconditionally.
	app.get("/v1/flows/:id/trailers", async (request, reply) => {
		const id = Number(/** @type {any} */ (request.params).id);
		const parsed = WS_MESSAGES_QUERY.safeParse(request.query);
		if (!Number.isInteger(id) || id <= 0 || !parsed.success) {
			return reply.code(400).send({ error: "invalid-request" });
		}
		if (getFlow(opts.db, id) === undefined) {
			return reply.code(404).send({ error: "not-found" });
		}
		return {
			trailers: listFlowTrailers(opts.db, id),
			total: countFlowTrailers(opts.db, id),
		};
	});

	app.get("/v1/flows/:id/body", async (request, reply) => {
		const id = Number(/** @type {any} */ (request.params).id);
		const parsed = BODY_QUERY.safeParse(request.query);
		if (!Number.isInteger(id) || id <= 0 || !parsed.success) {
			return reply.code(400).send({ error: "invalid-request" });
		}
		const { side, decoded } = parsed.data;
		if (decoded === true) {
			// the readable view: chunked framing removed, content-encoding
			// undone — what the sender's HttpView shows is still raw
			const flow = getFlow(opts.db, id);
			if (flow === undefined) {
				return reply.code(404).send({ error: "not-found" });
			}
			const { body } = decodedBody(
				flow,
				side,
				getFlowBody(opts.db, opts.blobStore ?? null, id, side),
			);
			return reply
				.code(200)
				.header("content-type", "application/octet-stream")
				.send(body);
		}
		const body = getFlowBody(opts.db, opts.blobStore ?? null, id, side);
		if (body === null) {
			return reply.code(404).send({ error: "not-found" });
		}
		return reply
			.code(200)
			.header("content-type", "application/octet-stream")
			.send(body);
	});

	// The Render preview: the target's document, prepared for display and
	// served with a CSP that keeps it inert (no scripts, opaque origin,
	// no forms, no top navigation). The UI shows it in a sandboxed frame.
	app.get("/v1/flows/:id/render", async (request, reply) => {
		const id = Number(/** @type {any} */ (request.params).id);
		const parsed = BODY_QUERY.safeParse(request.query);
		if (!Number.isInteger(id) || id <= 0 || !parsed.success) {
			return reply.code(400).send({ error: "invalid-request" });
		}
		const { side, meta } = parsed.data;
		const flow = getFlow(opts.db, id);
		if (flow === undefined) {
			return reply.code(404).send({ error: "not-found" });
		}
		const raw = getFlowBody(opts.db, opts.blobStore ?? null, id, side);
		if (raw === null) {
			return reply.code(404).send({ error: "not-found" });
		}
		const { body, contentType } = decodedBody(flow, side, raw);
		const preview = buildPreview({
			body,
			contentType,
			baseUrl: flowBaseUrl(flow),
		});
		if (meta === true) {
			// what the UI needs to decide how to display the preview
			return {
				renderable: preview !== null,
				kind: preview?.kind ?? null,
				contentType: preview?.contentType ?? null,
			};
		}
		if (preview === null) {
			return reply.code(415).send({ error: "not-renderable" });
		}
		return reply
			.code(200)
			.header("content-type", preview.contentType)
			.header("x-content-type-options", "nosniff")
			.header("cache-control", "no-store")
			.header(
				"content-security-policy",
				preview.kind === "image" ? "sandbox; default-src 'none'" : PREVIEW_CSP,
			)
			.send(preview.body);
	});

	app.delete("/v1/flows", async (request, reply) => {
		const parsed = DELETE_FLOWS.safeParse(request.body);
		if (!parsed.success) {
			return reply
				.code(400)
				.send({ error: "invalid-ids", message: parsed.error.message });
		}
		const deleted =
			"all" in parsed.data
				? clearFlows(opts.db)
				: deleteFlows(opts.db, parsed.data.ids);
		// Stage 2.5: stale rule-derived verdicts are flagged when flows die.
		const verdictsInvalidated = invalidateAfterFlowDeletion(
			opts.db,
			"all" in parsed.data ? null : parsed.data.ids,
		);
		return { deleted, verdicts_invalidated: verdictsInvalidated };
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
			...(parsed.data.notes !== undefined ? { notes: parsed.data.notes } : {}),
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
		// pruning: in-scope flows that no longer match any remaining rule
		// (their last include rule is gone) are deleted with their text,
		// findings and links — history and sitemap lose them at once
		const remaining = listScopeRules(opts.db);
		const doomed = listFlows(opts.db, { limit: 1_000_000, inScope: true })
			.filter((f) => !matchScope(remaining, f.host, f.target || "/"))
			.map((f) => f.id);
		let flowsDeleted = 0;
		if (doomed.length > 0) {
			opts.db.transaction(() => {
				flowsDeleted = deleteFlows(opts.db, doomed);
			})();
			invalidateAfterFlowDeletion(opts.db, doomed);
		}
		return { deleted: 1, flows_deleted: flowsDeleted };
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
}
