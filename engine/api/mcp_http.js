// Engine-hosted Streamable HTTP MCP endpoint (Phase 3 Stage 0.6).
//
// `bc serve` hosts the same MCP tool set over Streamable HTTP at /v1/mcp,
// behind the ADR-27 local API auth: the global hook enforces the loopback
// Host allowlist and a matching Origin, and this route additionally requires
// the per-run bearer credential — cookies are deliberately NOT accepted, so
// a browser-originated request can never ride the session cookie into the
// agent surface (no CSRF path). `bc mcp` bridges stdio clients to this
// endpoint (./mcp_bridge.js); advanced HTTP clients may connect directly.
//
// Sessions follow the Streamable HTTP spec: one transport (and one MCP
// server instance) per `Mcp-Session-Id`, created by the initialize POST and
// terminated by DELETE (or when the client's streams die).
import { randomUUID } from "node:crypto";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createMcpServer } from "./mcp_server.js";

/** Concurrent MCP sessions one engine hosts. */
const MAX_SESSIONS = 32;

/**
 * @typedef {Object} McpHttpOptions
 * @property {import("better-sqlite3").Database} db
 * @property {import("../store/blobs.js").BlobStore | null} [blobStore]
 * @property {import("../pipeline/hooks.js").HookRegistry} [hooks]
 * @property {(input: { targetUrl: string, maxPages: number, maxRequests: number, timeoutMs: number, caseId?: number, actor: "user" | "agent" }) => Promise<unknown>} [discovery]
 */

/**
 * @param {import("fastify").FastifyRequest} request
 * @param {string} name
 * @returns {string | undefined}
 */
function headerOf(request, name) {
	const value = request.headers[name.toLowerCase()];
	return typeof value === "string" ? value : undefined;
}

/**
 * Mounts POST/GET/DELETE /v1/mcp on the API app. The global auth hook has
 * already rejected bad Host/Origin/credentials by the time these run; what
 * is left is the bearer-only rule and session routing.
 * @param {import("fastify").FastifyInstance} app
 * @param {McpHttpOptions} opts
 */
export function registerMcpHttpRoute(app, opts) {
	/** @type {Map<string, { transport: StreamableHTTPServerTransport, server: import("@modelcontextprotocol/sdk/server/mcp.js").McpServer }>} */
	const sessions = new Map();

	/**
	 * @param {import("fastify").FastifyRequest} request
	 * @param {import("fastify").FastifyReply} reply
	 */
	function requireBearer(request, reply) {
		const authorization = request.headers.authorization;
		if (
			typeof authorization !== "string" ||
			!authorization.startsWith("Bearer ")
		) {
			// cookie auth is rejected on purpose: the MCP surface has no
			// browser session and must not grow a CSRF path (Stage 0.6)
			reply.code(403).send({
				error: "mcp-bearer-required",
				message:
					"/v1/mcp accepts the per-run bearer credential only; cookie auth is not an MCP path",
			});
			return false;
		}
		return true;
	}

	/** @param {import("fastify").FastifyReply} reply */
	function unknownSession(reply) {
		return reply.code(404).send({
			error: "mcp-session-unknown",
			message:
				"no MCP session with this Mcp-Session-Id; send an initialize POST without the header to start one",
		});
	}

	/**
	 * @param {import("fastify").FastifyRequest} request
	 * @param {import("fastify").FastifyReply} reply
	 */
	async function startSession(request, reply) {
		if (sessions.size >= MAX_SESSIONS) {
			return reply.code(429).send({
				error: "mcp-session-limit",
				message: `the engine hosts at most ${MAX_SESSIONS} MCP sessions; terminate one (DELETE) first`,
			});
		}
		/** @type {{ transport: StreamableHTTPServerTransport, server: import("@modelcontextprotocol/sdk/server/mcp.js").McpServer }} */
		let entry;
		const transport = new StreamableHTTPServerTransport({
			sessionIdGenerator: () => randomUUID(),
			onsessioninitialized: (sessionId) => {
				if (entry !== undefined) sessions.set(sessionId, entry);
			},
			onsessionclosed: (sessionId) => {
				const stored = sessions.get(sessionId);
				sessions.delete(sessionId);
				if (stored !== undefined) {
					void stored.server.close();
					void stored.transport.close();
				}
			},
		});
		const server = createMcpServer({
			db: opts.db,
			blobStore: opts.blobStore ?? null,
			...(opts.hooks === undefined ? {} : { hooks: opts.hooks }),
			...(opts.discovery === undefined ? {} : { discovery: opts.discovery }),
		});
		entry = { transport, server };
		// a client that walks away without DELETE: drop the session when its
		// streams die so the map cannot leak
		transport.onclose = () => {
			const sessionId = transport.sessionId;
			if (
				sessionId !== undefined &&
				sessions.get(sessionId)?.transport === transport
			) {
				sessions.delete(sessionId);
			}
			void server.close();
		};
		await server.connect(transport);
		reply.hijack();
		await transport.handleRequest(request.raw, reply.raw, request.body);
	}

	app.post("/v1/mcp", async (request, reply) => {
		if (!requireBearer(request, reply)) return reply;
		const sessionId = headerOf(request, "mcp-session-id");
		if (sessionId === undefined) {
			// only an initialize POST may open a session — pre-checking keeps a
			// stream of garbage POSTs from leaking server instances (the
			// transport would answer 400 anyway, after the fact)
			const body = /** @type {{ method?: unknown } | undefined} */ (
				request.body
			);
			if (
				body === null ||
				typeof body !== "object" ||
				body.method !== "initialize"
			) {
				return reply.code(400).send({
					error: "mcp-initialize-required",
					message:
						"a session starts with an initialize POST; later messages carry Mcp-Session-Id",
				});
			}
			await startSession(request, reply);
			return reply;
		}
		const entry = sessions.get(sessionId);
		if (entry === undefined) return unknownSession(reply);
		reply.hijack();
		await entry.transport.handleRequest(request.raw, reply.raw, request.body);
		return reply;
	});

	app.get("/v1/mcp", async (request, reply) => {
		if (!requireBearer(request, reply)) return reply;
		const sessionId = headerOf(request, "mcp-session-id");
		const entry = sessionId === undefined ? undefined : sessions.get(sessionId);
		if (entry === undefined) return unknownSession(reply);
		// the standalone SSE stream: server→client notifications and
		// elicitation ride this connection
		reply.hijack();
		await entry.transport.handleRequest(request.raw, reply.raw, undefined);
		return reply;
	});

	app.delete("/v1/mcp", async (request, reply) => {
		if (!requireBearer(request, reply)) return reply;
		const sessionId = headerOf(request, "mcp-session-id");
		const entry = sessionId === undefined ? undefined : sessions.get(sessionId);
		if (entry === undefined) return unknownSession(reply);
		reply.hijack();
		await entry.transport.handleRequest(request.raw, reply.raw, undefined);
		return reply;
	});
}
