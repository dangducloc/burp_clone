// Engine API routes: views. Split out of rest.js so no file crosses the
// 400-line rule. Registered by createApiApp with the shared deps object.
import { createReadStream } from "node:fs";
import { z } from "zod";
import { decodeContent, unchunk } from "../../http/decode.js";
import { findHeader } from "../../http/model.js";
import { parseResponse } from "../../http/parser.js";
import {
	exportProjectSnapshot,
	removeTempFile,
	snapshotFilename,
	tempSnapshotPath,
} from "../../project/snapshot.js";
import { decodeText } from "../../store/blobs.js";
import {
	addAuditEntry,
	getFlow,
	getFlowBody,
	listFlows,
	listPassiveFindingGroups,
	listPassiveFindings,
	listPassiveGroupOccurrences,
	listSitemapRows,
	savePassiveFindings,
} from "../../store/repo.js";
import { compareMessages } from "../../tools/comparer.js";
import { exportRequest } from "../../tools/export/index.js";
import { runPassiveChecks } from "../../tools/passive/index.js";
import { buildSitemap } from "../../tools/sitemap.js";
import { COMPARE_INPUT, EXPORT_INPUT, PASSIVE_SCAN } from "../rest_schemas.js";
import { flowMessage } from "../rest_serialize.js";

/**
 * @param {import("fastify").FastifyInstance} app
 * @param {import("./index.js").RouteDeps} deps
 */
export function registerViewRoutes(app, deps) {
	const { opts } = deps;

	app.get("/v1/sitemap", async (request) => {
		const parsed = z
			.object({
				host: z.string().min(1).max(253).optional(),
				in_scope: z
					.enum(["0", "1"])
					.transform((v) => v === "1")
					.optional(),
			})
			.safeParse(request.query);
		const filters = parsed.success
			? {
					...(parsed.data.host !== undefined ? { host: parsed.data.host } : {}),
					...(parsed.data.in_scope !== undefined
						? { inScope: parsed.data.in_scope }
						: {}),
				}
			: {};
		return buildSitemap(listSitemapRows(opts.db, filters));
	});

	app.post("/v1/compare", async (request, reply) => {
		const parsed = COMPARE_INPUT.safeParse(request.body);
		if (!parsed.success) {
			return reply
				.code(400)
				.send({ error: "invalid-request", message: parsed.error.message });
		}
		const a = flowMessage(
			opts.db,
			opts.blobStore ?? null,
			parsed.data.a.flow_id,
			parsed.data.a.side,
		);
		const b = flowMessage(
			opts.db,
			opts.blobStore ?? null,
			parsed.data.b.flow_id,
			parsed.data.b.side,
		);
		if (a === null || b === null) {
			return reply.code(404).send({ error: "not-found" });
		}
		return compareMessages(a, b);
	});

	app.post("/v1/passive/scan", async (request, reply) => {
		const parsed = PASSIVE_SCAN.safeParse(request.body ?? {});
		if (!parsed.success) {
			return reply
				.code(400)
				.send({ error: "invalid-request", message: parsed.error.message });
		}
		const { ids, limit } = parsed.data;
		// newest flows first, complete responses only — passive checks are
		// read-only and never send anything, so this is safe on any host
		/** @type {import("../../store/repo.js").FlowRow[]} */
		const flows =
			ids === undefined
				? listFlows(opts.db, { limit }).filter((f) => f.res_head !== null)
				: /** @type {import("../../store/repo.js").FlowRow[]} */ (
						ids
							.map((id) => getFlow(opts.db, id))
							.filter((f) => f !== undefined && f.res_head !== null)
					);
		/** @type {Array<{ flow_id: number, findings: unknown[], error?: string }>} */
		const scanned = [];
		for (const flow of /** @type {import("../../store/repo.js").FlowRow[]} */ (
			flows
		)) {
			if (flow.res_head === null) continue;
			try {
				const res = parseResponse(flow.res_head);
				let bodyText = "";
				const body = getFlowBody(
					opts.db,
					opts.blobStore ?? null,
					flow.id,
					"res",
				);
				if (body !== null && body.length > 0) {
					// deframe + decompress exactly like the proxy's text recording
					let raw = body;
					if (res.bodyKind === "chunked") raw = unchunk(raw).body;
					const encoding = findHeader(res.headers, "content-encoding") ?? "";
					const decoded = decodeContent(raw, encoding, {
						maxOutputLength: 4 * 1024 * 1024,
					});
					const text = decodeText(decoded.body);
					if (text !== null) bodyText = text;
				}
				const findings = runPassiveChecks(res, bodyText, {
					scheme: flow.scheme === "https" ? "https" : "http",
				});
				savePassiveFindings(opts.db, flow.id, findings);
				scanned.push({ flow_id: flow.id, findings });
			} catch (err) {
				// one bad flow must not abort the whole scan
				scanned.push({
					flow_id: flow.id,
					findings: [],
					error: err instanceof Error ? err.message : String(err),
				});
			}
		}
		return { scanned: scanned.length, results: scanned };
	});

	app.get("/v1/passive/findings", async (request, reply) => {
		const parsed = z
			.object({
				limit: z.coerce.number().int().min(1).max(10000).default(200),
				offset: z.coerce.number().int().min(0).default(0),
				check_id: z.string().min(1).max(64).optional(),
				severity: z.enum(["low", "medium", "high"]).optional(),
			})
			.safeParse(request.query);
		if (!parsed.success) {
			return reply
				.code(400)
				.send({ error: "invalid-request", message: parsed.error.message });
		}
		const { check_id, severity, ...paging } = parsed.data;
		return {
			findings: listPassiveFindings(opts.db, {
				...paging,
				...(check_id !== undefined ? { checkId: check_id } : {}),
				...(severity !== undefined ? { severity } : {}),
			}),
		};
	});

	// Stage 0.8: cross-flow dedupe view — one row per versioned root-cause
	// signature, with occurrence counts and the affected distinct flows.
	app.get("/v1/passive/groups", async (request, reply) => {
		const parsed = z
			.object({
				limit: z.coerce.number().int().min(1).max(1000).default(200),
				severity: z.enum(["low", "medium", "high"]).optional(),
			})
			.safeParse(request.query);
		if (!parsed.success) {
			return reply
				.code(400)
				.send({ error: "invalid-request", message: parsed.error.message });
		}
		const { limit, severity } = parsed.data;
		const groups = listPassiveFindingGroups(
			opts.db,
			severity !== undefined ? { limit, severity } : { limit },
		);
		return {
			groups: groups.map((g) => ({
				...g,
				occurrences: listPassiveGroupOccurrences(opts.db, {
					checkId: g.check_id,
					signatureVersion: g.signature_version,
					rootCauseKey: g.root_cause_key,
				}),
			})),
		};
	});

	app.post("/v1/export", async (request, reply) => {
		const parsed = EXPORT_INPUT.safeParse(request.body);
		if (!parsed.success) {
			return reply
				.code(400)
				.send({ error: "invalid-request", message: parsed.error.message });
		}
		const { flow_id, format, scheme } = parsed.data;
		const flow = getFlow(opts.db, flow_id);
		if (flow === undefined) {
			return reply.code(404).send({ error: "not-found" });
		}
		const req = flowMessage(opts.db, opts.blobStore ?? null, flow_id, "req");
		if (req === null) {
			return reply.code(404).send({ error: "not-found" });
		}
		return {
			format,
			code: exportRequest(
				req,
				format,
				// the flow knows its own scheme — the caller only overrides
				scheme !== undefined
					? { scheme }
					: { scheme: flow.scheme === "https" ? "https" : "http" },
			),
		};
	});

	// project snapshot: a self-contained SQLite file (flows + text +
	// findings + inlined blobs) streamed to the browser's save dialog —
	// Burp's "save project to disk". Restore is offline (`bc project
	// restore`); a running engine never swaps its own database.
	app.get("/v1/project/export", async (_request, reply) => {
		if (opts.blobStore === undefined || opts.blobStore === null) {
			return reply.code(503).send({ error: "no-blob-store" });
		}
		const name = snapshotFilename();
		const outPath = tempSnapshotPath(opts.tempDir ?? opts.blobStore.dir, name);
		try {
			const stats = exportProjectSnapshot(opts.db, opts.blobStore.dir, outPath);
			addAuditEntry(opts.db, {
				actor: "user",
				action: "project-export",
				params: JSON.stringify({ name, ...stats }),
				resultSummary: `exported project snapshot ${name}`,
			});
		} catch (err) {
			return reply.code(500).send({
				error: "export-failed",
				message: err instanceof Error ? err.message : String(err),
			});
		}
		reply.header("content-disposition", `attachment; filename="${name}"`);
		reply.header("content-type", "application/x-sqlite3");
		return createReadStream(outPath).on("close", () => removeTempFile(outPath));
	});
}
