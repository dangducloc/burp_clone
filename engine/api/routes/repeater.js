// Engine API routes: repeater. Split out of rest.js so no file crosses the
// 400-line rule. Registered by createApiApp with the shared deps object.
import {
	FrozenError,
	InvalidRequestError,
	NetworkBudgetError,
	OutOfScopeError,
	sendRaw,
	TargetAmbiguousError,
} from "../../pipeline/sender.js";
import { addAuditEntry } from "../../store/repo.js";
import { transform } from "../../tools/decoder.js";
import {
	listRepeaterPocSummaries,
	parkRepeaterPoc,
	takeRepeaterPocs,
} from "../../tools/repeater.js";
import {
	DECODE_INPUT,
	REPEATER_POC_INPUT,
	REPEATER_POC_QUERY,
	REPEATER_SEND,
} from "../rest_schemas.js";
import { sendFailure } from "../rest_serialize.js";

/**
 * @param {import("fastify").FastifyInstance} app
 * @param {import("./index.js").RouteDeps} deps
 */
export function registerRepeaterRoutes(app, deps) {
	const { opts, hooks, macros } = deps;

	app.post("/v1/repeater/send", async (request, reply) => {
		const parsed = REPEATER_SEND.safeParse(request.body);
		if (!parsed.success) {
			return reply
				.code(400)
				.send({ error: "invalid-request", message: parsed.error.message });
		}
		const raw = Buffer.from(parsed.data.raw_b64, "base64");
		/** @type {Buffer} */
		let sendBytes = raw;
		const macroIds = parsed.data.macro_ids ?? [];
		if (macroIds.length > 0) {
			try {
				// the macro's own requests resolve against the same explicit
				// target as the send itself (Stage 0.2)
				const resolved = await macros.resolve({
					raw,
					macroIds,
					...(parsed.data.scheme !== undefined
						? { scheme: parsed.data.scheme }
						: {}),
					...(parsed.data.port !== undefined ? { port: parsed.data.port } : {}),
				});
				if (resolved.missing.length > 0) {
					return reply
						.code(422)
						.send({ error: "missing-tokens", missing: resolved.missing });
				}
				sendBytes = resolved.raw;
			} catch (err) {
				return sendFailure(reply, err);
			}
		}
		try {
			const result = await sendRaw({
				db: opts.db,
				blobStore: opts.blobStore,
				raw: sendBytes,
				source: "repeater",
				followRedirects: parsed.data.follow_redirects,
				cookieJar: parsed.data.cookie_jar,
				scheme: parsed.data.scheme,
				port: parsed.data.port,
				hooks,
			});
			return {
				flow_id: result.flowId,
				status: result.status,
				// The first-hop bytes after macro resolution. Returning them lets
				// the UI show what went out without resolving the macros again.
				req_b64: sendBytes.toString("base64"),
				res_b64: result.resRaw.toString("base64"),
				hops: result.hops,
			};
		} catch (err) {
			if (err instanceof OutOfScopeError) {
				return reply.code(403).send({
					error: "out-of-scope",
					host: err.target.host,
					port: err.target.port,
					path: err.target.path,
				});
			}
			if (err instanceof NetworkBudgetError) {
				return reply
					.code(429)
					.send({ error: "network-budget-exceeded", message: err.message });
			}
			if (err instanceof InvalidRequestError) {
				return reply
					.code(400)
					.send({ error: "invalid-request", message: err.message });
			}
			if (err instanceof TargetAmbiguousError) {
				// Stage 0.2: the UI derives the scheme from the recorded flow;
				// a call without one is refused pre-socket
				return reply
					.code(422)
					.send({ error: "target-ambiguous", message: err.message });
			}
			if (err instanceof FrozenError) {
				// Stage 1.4: the operator kill switch refuses the send
				return reply
					.code(423)
					.send({ error: "frozen", level: err.level, message: err.message });
			}
			return reply.code(502).send({
				error: "send-failed",
				message: err instanceof Error ? err.message : String(err),
			});
		}
	});

	// --- the Repeater POC queue (ADR-24) -------------------------------
	//
	// Parking a POC sends nothing: the request bytes are stored and the UI
	// opens them as a new Repeater tab. The MCP server writes the same rows
	// from its own process — the database is the hand-off.

	app.post("/v1/repeater/pocs", async (request, reply) => {
		const parsed = REPEATER_POC_INPUT.safeParse(request.body);
		if (!parsed.success) {
			return reply
				.code(400)
				.send({ error: "invalid-request", message: parsed.error.message });
		}
		const raw = Buffer.from(parsed.data.raw_b64, "base64");
		try {
			const poc = parkRepeaterPoc({
				db: opts.db,
				blobStore: opts.blobStore ?? null,
				poc: {
					raw,
					name: parsed.data.name,
					scheme: parsed.data.scheme,
					port: parsed.data.port,
					flowId: parsed.data.flow_id,
					notes: parsed.data.notes,
				},
			});
			addAuditEntry(opts.db, {
				actor: "user",
				action: "repeater-poc-save",
				params: JSON.stringify({
					poc_id: poc.id,
					host: poc.host,
					target: poc.target,
				}),
				resultSummary: `parked POC #${poc.id} for the Repeater (nothing sent)`,
			});
			return reply.code(201).send({ poc });
		} catch (err) {
			if (err instanceof OutOfScopeError) {
				return reply.code(403).send({
					error: "out-of-scope",
					host: err.target.host,
					port: err.target.port,
					path: err.target.path,
				});
			}
			if (err instanceof InvalidRequestError) {
				return reply
					.code(400)
					.send({ error: "invalid-request", message: err.message });
			}
			return sendFailure(reply, err);
		}
	});

	app.get("/v1/repeater/pocs", async (request, reply) => {
		const parsed = REPEATER_POC_QUERY.safeParse(request.query);
		if (!parsed.success) {
			return reply
				.code(400)
				.send({ error: "invalid-query", message: parsed.error.message });
		}
		const { limit, claimed } = parsed.data;
		return {
			pocs: listRepeaterPocSummaries({
				db: opts.db,
				limit,
				...(claimed === undefined ? {} : { claimed }),
			}),
		};
	});

	// The UI takes the pending POCs: they are marked handed-off in the same
	// transaction, so two tabs never import the same one twice.
	app.post("/v1/repeater/pocs/claim", async (request, reply) => {
		const parsed = REPEATER_POC_QUERY.safeParse(request.body ?? {});
		if (!parsed.success) {
			return reply
				.code(400)
				.send({ error: "invalid-request", message: parsed.error.message });
		}
		return {
			pocs: takeRepeaterPocs({
				db: opts.db,
				blobStore: opts.blobStore ?? null,
				limit: parsed.data.limit,
			}),
		};
	});

	app.post("/v1/decode", async (request, reply) => {
		const parsed = DECODE_INPUT.safeParse(request.body);
		if (!parsed.success) {
			return reply
				.code(400)
				.send({ error: "invalid-request", message: parsed.error.message });
		}
		const input = Buffer.from(parsed.data.input_b64, "base64");
		try {
			const { output, json } = transform(
				parsed.data.op,
				parsed.data.direction,
				input,
			);
			return { output_b64: output.toString("base64"), json };
		} catch (err) {
			return reply.code(422).send({
				error: "decode-failed",
				message: err instanceof Error ? err.message : String(err),
			});
		}
	});
}
