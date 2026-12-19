// Engine API routes: macro. Split out of rest.js so no file crosses the
// 400-line rule. Registered by createApiApp with the shared deps object.
import { serializeMacro } from "../../tools/macro/manager.js";
import { MACRO_INPUT, MACRO_PATCH, MACRO_RESOLVE } from "../rest_schemas.js";
import { sendFailure } from "../rest_serialize.js";

/**
 * @param {import("fastify").FastifyInstance} app
 * @param {import("./index.js").RouteDeps} deps
 */
export function registerMacroRoutes(app, deps) {
	const { macros } = deps;

	// --- M10: macros, sitemap, comparer --------------------------------

	app.get("/v1/macros", async () => ({
		macros: macros.list().map(serializeMacro),
	}));

	app.post("/v1/macros", async (request, reply) => {
		const parsed = MACRO_INPUT.safeParse(request.body);
		if (!parsed.success) {
			return reply
				.code(400)
				.send({ error: "invalid-macro", message: parsed.error.message });
		}
		try {
			const id = macros.create({
				name: parsed.data.name,
				raw: Buffer.from(parsed.data.raw_b64, "base64"),
				extractions: parsed.data.extractions ?? [],
				notes: parsed.data.notes,
			});
			const macro = macros.get(id);
			return reply.code(201).send({
				macro: serializeMacro(
					/** @type {import("../../store/repo.js").MacroRow} */ (macro),
				),
			});
		} catch (err) {
			return sendFailure(reply, err);
		}
	});

	app.post("/v1/macros/resolve", async (request, reply) => {
		const parsed = MACRO_RESOLVE.safeParse(request.body);
		if (!parsed.success) {
			return reply
				.code(400)
				.send({ error: "invalid-request", message: parsed.error.message });
		}
		try {
			const resolved = await macros.resolve({
				raw: Buffer.from(parsed.data.raw_b64, "base64"),
				macroIds: parsed.data.macro_ids,
				...(parsed.data.scheme !== undefined
					? { scheme: parsed.data.scheme }
					: {}),
				...(parsed.data.port !== undefined ? { port: parsed.data.port } : {}),
			});
			return {
				raw_b64: resolved.raw.toString("base64"),
				tokens: resolved.tokens,
				missing: resolved.missing,
				used: resolved.used,
				runs: resolved.runs,
			};
		} catch (err) {
			return sendFailure(reply, err);
		}
	});

	app.get("/v1/macros/:id", async (request, reply) => {
		const id = Number(/** @type {any} */ (request.params).id);
		if (!Number.isInteger(id) || id <= 0) {
			return reply.code(400).send({ error: "invalid-id" });
		}
		const macro = macros.get(id);
		if (macro === undefined) {
			return reply.code(404).send({ error: "not-found" });
		}
		return { macro: serializeMacro(macro) };
	});

	app.patch("/v1/macros/:id", async (request, reply) => {
		const id = Number(/** @type {any} */ (request.params).id);
		const parsed = MACRO_PATCH.safeParse(request.body);
		if (!Number.isInteger(id) || id <= 0 || !parsed.success) {
			return reply
				.code(400)
				.send({ error: "invalid-request", message: parsed.error?.message });
		}
		try {
			const macro = macros.update(id, {
				...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
				...(parsed.data.raw_b64 !== undefined
					? { raw: Buffer.from(parsed.data.raw_b64, "base64") }
					: {}),
				...(parsed.data.extractions !== undefined
					? { extractions: parsed.data.extractions }
					: {}),
				...(parsed.data.notes !== undefined
					? { notes: parsed.data.notes }
					: {}),
			});
			if (macro === undefined) {
				return reply.code(404).send({ error: "not-found" });
			}
			return { macro: serializeMacro(macro) };
		} catch (err) {
			return sendFailure(reply, err);
		}
	});

	app.delete("/v1/macros/:id", async (request, reply) => {
		const id = Number(/** @type {any} */ (request.params).id);
		if (!Number.isInteger(id) || id <= 0) {
			return reply.code(400).send({ error: "invalid-id" });
		}
		const ok = macros.remove(id);
		if (!ok) return reply.code(404).send({ error: "not-found" });
		return { deleted: 1 };
	});

	app.post("/v1/macros/:id/run", async (request, reply) => {
		const id = Number(/** @type {any} */ (request.params).id);
		if (!Number.isInteger(id) || id <= 0) {
			return reply.code(400).send({ error: "invalid-id" });
		}
		// Stage 0.2: an origin-form macro request needs an explicit scheme
		const body = /** @type {Record<string, unknown>} */ (request.body ?? {});
		const scheme =
			body.scheme === "https"
				? "https"
				: body.scheme === "http"
					? "http"
					: undefined;
		const port = typeof body.port === "number" ? body.port : undefined;
		try {
			const result = await macros.run(id, {
				...(scheme !== undefined ? { scheme } : {}),
				...(port !== undefined ? { port } : {}),
			});
			return {
				macro: serializeMacro(result.macro),
				tokens: result.tokens,
				missing: result.missing,
				flow_id: result.flowId,
				status: result.status,
			};
		} catch (err) {
			return sendFailure(reply, err);
		}
	});
}
