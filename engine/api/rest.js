import fastifyWebsocket from "@fastify/websocket";
import Fastify from "fastify";
import { makeProviderFromEnv } from "../../agent/providers/index.js";
import { AgentTaskManager } from "../agent/index.js";
import { ChatManager } from "../chat/index.js";
import { HookRegistry } from "../pipeline/hooks.js";
import { IntruderManager } from "../tools/intruder/manager.js";
import { MacroManager } from "../tools/macro/manager.js";
import { OastManager } from "../tools/oast/manager.js";
import { ScannerManager } from "../tools/scanner/manager.js";
import { DEFAULT_BODY_LIMIT } from "./rest_schemas.js";
import {
	registerBrowserRoutes,
	registerChatRoutes,
	registerDataRoutes,
	registerEventRoutes,
	registerHookRoutes,
	registerIntruderRoutes,
	registerMacroRoutes,
	registerOastRoutes,
	registerRepeaterRoutes,
	registerRulesRoutes,
	registerScannerRoutes,
	registerViewRoutes,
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
	const app = Fastify({ bodyLimit: opts.bodyLimit ?? DEFAULT_BODY_LIMIT });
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
	const scanner =
		opts.scanner ??
		new ScannerManager({
			db: opts.db,
			blobStore: opts.blobStore ?? null,
			...(opts.hooks !== undefined ? { hooks: opts.hooks } : {}),
		});
	const intruder =
		opts.intruder ??
		new IntruderManager({
			db: opts.db,
			blobStore: opts.blobStore ?? null,
			payloadDir: opts.payloadDir ?? "data/payloads",
			hooks,
		});
	const macros =
		opts.macros ??
		new MacroManager({
			db: opts.db,
			blobStore: opts.blobStore ?? null,
			hooks,
		});
	// the chatbot provider comes from the environment and is built lazily, so
	// an API without keys still serves everything else (chat answers 503)
	const chat =
		opts.chat ??
		new ChatManager({
			db: opts.db,
			blobStore: opts.blobStore ?? null,
			makeProvider: () => makeProviderFromEnv(),
		});
	// the multi-step agent shares the chatbot's provider (and its hot-swap),
	// but runs read-only goals of its own (post-MVP backlog, ADR-20)
	const agentTasks =
		opts.agentTasks ??
		new AgentTaskManager({
			db: opts.db,
			blobStore: opts.blobStore ?? null,
			getProvider: () => chat.getProvider(),
		});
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
		scanner,
		intruder,
		macros,
		chat,
		agentTasks,
	};
	app.register(fastifyWebsocket, { options: { maxPayload: 1024 * 1024 } });
	app.register(async function routes(_fastify) {
		registerDataRoutes(app, deps);
		registerBrowserRoutes(app, deps);
		registerRulesRoutes(app, deps);
		registerRepeaterRoutes(app, deps);
		registerIntruderRoutes(app, deps);
		registerScannerRoutes(app, deps);
		registerOastRoutes(app, deps);
		registerMacroRoutes(app, deps);
		registerViewRoutes(app, deps);
		registerHookRoutes(app, deps);
		registerChatRoutes(app, deps);
		registerEventRoutes(app, deps);
	});

	return app;
}
