import fastifyWebsocket from "@fastify/websocket";
import Fastify from "fastify";
import { HookRegistry } from "../pipeline/hooks.js";
import { IntruderManager } from "../tools/intruder/manager.js";
import { MacroManager } from "../tools/macro/manager.js";
import { OastManager } from "../tools/oast/manager.js";
import { WsRepeaterManager } from "../tools/ws_repeater/manager.js";
import { registerApiAuth } from "./auth.js";
import { registerMcpHttpRoute } from "./mcp_http.js";
import { DEFAULT_BODY_LIMIT } from "./rest_schemas.js";
import {
	registerAuditRoutes,
	registerAuthzRoutes,
	registerBrowserRoutes,
	registerCaRoutes,
	registerCaseRoutes,
	registerChainRoutes,
	registerControlRoutes,
	registerDataRoutes,
	registerDiscoveryRoutes,
	registerEventRoutes,
	registerExtensionRoutes,
	registerHookRoutes,
	registerIntruderRoutes,
	registerMacroRoutes,
	registerOastRoutes,
	registerRepeaterRoutes,
	registerRoleRoutes,
	registerRulesRoutes,
	registerViewRoutes,
	registerWsRepeaterRoutes,
} from "./routes/index.js";
import { registerStaticUi } from "./static.js";

// the createApiApp options typedef lives with the move-only helpers; alias it
/** @typedef {import("./rest_serialize.js").ApiAppOptions} ApiAppOptions */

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
	const app = Fastify({
		bodyLimit: opts.bodyLimit ?? DEFAULT_BODY_LIMIT,
		// a graceful shutdown must not wait for idle keep-alive connections
		forceCloseConnections: true,
	});
	/** @type {Set<import("node:net").Socket>} */
	const serverSockets = new Set();
	app.server.on("connection", (socket) => {
		serverSockets.add(socket);
		socket.on("close", () => serverSockets.delete(socket));
	});
	// @ts-expect-error Fastify also exposes a callback close overload; this
	// wrapper deliberately provides the promise form used by engine shutdown.
	app.close = async () => {
		// Track and destroy upgraded TCP connections as well as ordinary HTTP.
		// Closing Fastify first can otherwise leave the process alive forever.
		for (const socket of serverSockets) socket.destroy();
		serverSockets.clear();
		const ws = app.websocketServer;
		if (ws !== undefined) {
			for (const client of ws.clients) {
				client.terminate();
				ws.clients.delete(client);
			}
			ws.close();
		}
		app.server.closeAllConnections();
		if (app.server.listening) app.server.close();
		await new Promise((resolve) => setImmediate(resolve));
		return undefined;
	};
	registerApiAuth(app, opts.auth);
	// binary uploads (the project snapshot import) arrive as raw bodies
	app.addContentTypeParser(
		["application/octet-stream", "application/x-sqlite3"],
		{ parseAs: "buffer" },
		(_req, body, done) => done(null, body),
	);
	// the built UI (packaged bundle) — registered before the routes so a
	// missing directory fails loudly at startup, not per request
	if (opts.uiDir !== undefined) {
		const served = registerStaticUi(app, { dir: opts.uiDir });
		if (!served) {
			throw new Error(`ui-dir does not exist: ${opts.uiDir}`);
		}
	}
	// the hook registry is DB-backed, so the API and the proxy always agree
	const hooks = opts.hooks ?? new HookRegistry({ db: opts.db });
	const oast =
		opts.oast ?? new OastManager({ db: opts.db, port: opts.oastPort ?? 8085 });
	const macros =
		opts.macros ??
		new MacroManager({
			db: opts.db,
			blobStore: opts.blobStore ?? null,
			hooks,
		});
	const intruder =
		opts.intruder ??
		new IntruderManager({
			db: opts.db,
			blobStore: opts.blobStore ?? null,
			payloadDir: opts.payloadDir ?? "data/payloads",
			hooks,
			// Stage 0.7: macros refresh before every Intruder request
			macros,
		});
	// the WS Repeater (Stage 5.3): `bc serve` shares its manager so session
	// frames land in the proxy's batch writer; standalone API apps get one
	// that writes directly
	const wsRepeater =
		opts.wsRepeater ??
		new WsRepeaterManager({ db: opts.db, blobStore: opts.blobStore ?? null });
	// The websocket plugin's onRoute hook only sees routes registered after it
	// boots (avvio order) — so every route below lives inside this nested
	// plugin. Routes registered directly on `app` would silently miss the
	// websocket:true transformation.
	// every route lives in ./routes/ (the 400-line rule); the shared managers
	// travel together as `deps`
	const deps = {
		opts,
		hooks,
		oast,
		intruder,
		macros,
		wsRepeater,
	};
	app.register(fastifyWebsocket, { options: { maxPayload: 1024 * 1024 } });
	app.register(async function routes(_fastify) {
		registerDataRoutes(app, deps);
		registerBrowserRoutes(app, deps);
		registerCaRoutes(app, deps);
		registerCaseRoutes(app, deps);
		registerChainRoutes(app, deps);
		registerControlRoutes(app, deps);
		registerAuditRoutes(app, deps);
		registerAuthzRoutes(app, deps);
		registerExtensionRoutes(app, deps);
		registerDiscoveryRoutes(app, deps);
		registerRulesRoutes(app, deps);
		registerRepeaterRoutes(app, deps);
		registerRoleRoutes(app, deps);
		registerIntruderRoutes(app, deps);
		registerOastRoutes(app, deps);
		registerMacroRoutes(app, deps);
		registerViewRoutes(app, deps);
		registerHookRoutes(app, deps);
		registerWsRepeaterRoutes(app, deps);
		registerEventRoutes(app, deps);
	});

	// Stage 0.6: the engine hosts the MCP tool set over Streamable HTTP too —
	// behind the same ADR-27 auth hook (plus the route's bearer-only rule),
	// so `bc mcp` can bridge stdio clients and HTTP clients get the identical
	// tool list. Not a websocket route: it lives outside the nested plugin.
	registerMcpHttpRoute(app, {
		db: opts.db,
		blobStore: opts.blobStore ?? null,
		hooks,
		discovery: opts.discovery ?? opts.browser?.discovery,
	});

	return app;
}
