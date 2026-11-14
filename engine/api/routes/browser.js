// Engine API routes: browser. Split out of rest.js so no file crosses the
// 400-line rule. Registered by createApiApp with the shared deps object.
import { z } from "zod";
import { emitBrowserMessage } from "../../store/bus.js";
import {
	addDomSinkEvent,
	findFlowForUrl,
	listBrowserEvents,
	listDomSinkEvents,
} from "../../store/repo.js";
import {
	BROWSER_OPEN,
	DOM_SINKS_INPUT,
	DOM_SINKS_QUERY,
	SEND_TO_REPEATER_INPUT,
} from "../rest_schemas.js";

/**
 * @param {import("fastify").FastifyInstance} app
 * @param {import("./index.js").RouteDeps} deps
 */
export function registerBrowserRoutes(app, deps) {
	const { opts } = deps;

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

	app.get("/v1/browser/tabs", async (_request, reply) => {
		if (!opts.browser) {
			return reply.code(501).send({ error: "browser-not-configured" });
		}
		return { tabs: opts.browser.tabs?.() ?? [] };
	});

	app.get("/v1/browser/events", async (request) => {
		const parsed = z
			.object({
				limit: z.coerce.number().int().min(1).max(1000).default(100),
				flow_id: z.coerce.number().int().positive().optional(),
			})
			.safeParse(request.query);
		const { limit, flow_id: flowId } = parsed.success
			? parsed.data
			: { limit: 100, flow_id: undefined };
		return {
			events: listBrowserEvents(opts.db, {
				limit,
				flowId,
			}),
		};
	});

	// --- backlog: the browser extension bridge ------------------------
	//
	// The extension's MAIN-world hook reports DOM sink assignments the
	// proxy cannot see. Reports are batched, treated as untrusted page
	// data (capped, stored as text) and linked to the flow the page most
	// likely belongs to.
	app.post("/v1/browser/dom-sinks", async (request, reply) => {
		const parsed = DOM_SINKS_INPUT.safeParse(request.body);
		if (!parsed.success) {
			return reply
				.code(400)
				.send({ error: "invalid-request", message: parsed.error.message });
		}
		let stored = 0;
		for (const event of parsed.data.events) {
			const flow =
				event.url === undefined
					? undefined
					: findFlowForUrl(opts.db, event.url);
			addDomSinkEvent(opts.db, {
				sink: event.sink,
				target: event.target,
				pageUrl: event.url,
				value: event.value,
				valueLen: event.value_len,
				truncated: (event.value_len ?? 0) > (event.value?.length ?? 0),
				flowId: flow?.id ?? null,
				tsMs: event.ts,
			});
			stored += 1;
		}
		emitBrowserMessage({ kind: "dom_sinks", count: stored });
		return reply.code(201).send({ stored });
	});

	app.get("/v1/browser/dom-sinks", async (request, reply) => {
		const parsed = DOM_SINKS_QUERY.safeParse(request.query);
		if (!parsed.success) {
			return reply.code(400).send({ error: "invalid-request" });
		}
		const rows = listDomSinkEvents(opts.db, {
			limit: parsed.data.limit,
			offset: parsed.data.offset,
			...(parsed.data.flow_id === undefined
				? {}
				: { flowId: parsed.data.flow_id }),
		});
		return {
			events: rows.map((row) => ({ ...row, truncated: row.truncated === 1 })),
		};
	});

	app.post("/v1/browser/send-to-repeater", async (request, reply) => {
		const parsed = SEND_TO_REPEATER_INPUT.safeParse(request.body);
		if (!parsed.success) {
			return reply.code(400).send({ error: "invalid-request" });
		}
		const flow = findFlowForUrl(opts.db, parsed.data.url);
		if (flow === undefined) {
			return reply.code(404).send({
				error: "no-flow",
				message: `the proxy has not seen ${parsed.data.url} yet`,
			});
		}
		// the UI is listening: it opens the flow in Repeater itself
		emitBrowserMessage({ kind: "send_to_repeater", flow_id: flow.id });
		return { flow_id: flow.id, target: flow.target };
	});
}
