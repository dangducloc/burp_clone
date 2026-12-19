// `bc mcp` stdio↔HTTP bridge (Phase 3 Stage 0.6).
//
// The bridge presents the ENGINE's MCP tool set to a stdio client and
// forwards everything to the engine-hosted /v1/mcp endpoint (./mcp_http.js).
// It is transparent by construction:
//   - the tool list is read from the engine on every `tools/list`, so the
//     bridge can never drift from the engine's set;
//   - `tools/call` params and results pass through verbatim;
//   - cancellation: the stdio client's `notifications/cancelled` aborts the
//     upstream request (the SDK sends the cancellation along);
//   - server→client requests (elicitation) are relayed to the stdio client
//     and its answer goes back unchanged — the bridge never answers for the
//     operator and never auto-approves;
//   - if the engine goes away, calls answer a typed `engine-unavailable`
//     error (never a silent hang or a fake success) and the next call
//     reconnects, re-reading the runtime record so a restarted engine's
//     rotated credential is picked up.
//
// A request that already reached the engine is never replayed after a
// transport failure — MCP sends are not idempotent, so the honest answer is
// `engine-unavailable`, not a duplicate send. Only a 404 "session unknown"
// (the engine provably did not process the POST) is retried once.

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
	StreamableHTTPClientTransport,
	StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
	CallToolRequestSchema,
	ElicitRequestSchema,
	ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { typedError, typedResult } from "./capability.js";
import { readApiRuntimeState } from "./runtime.js";

/**
 * @typedef {Object} BridgeOptions
 * @property {string} engineUrl - the engine's API base URL
 * @property {string} credential - per-run bearer from the runtime record
 * @property {number} [runtimePort] - re-read the runtime record on reconnect
 *   (a restarted engine on the same port rotates its credential)
 * @property {string} [runtimeDir] - where that runtime record lives
 *   (tests inject a temp dir; production uses data/runtime)
 * @property {import("@modelcontextprotocol/sdk/shared/transport.js").Transport} [stdioTransport]
 *   tests inject an in-memory pair; production uses stdio
 */

/**
 * @param {BridgeOptions} opts
 * @returns {{ engineUrl: string, credential: string }}
 */
function currentEngineAuth(opts) {
	if (opts.runtimePort !== undefined) {
		const state = readApiRuntimeState(opts.runtimePort, opts.runtimeDir);
		if (state !== null) {
			return { engineUrl: state.engineUrl, credential: state.credential };
		}
	}
	return { engineUrl: opts.engineUrl, credential: opts.credential };
}

/** @param {string} engineUrl */
function engineUnavailable(engineUrl) {
	return typedResult(
		typedError(
			"engine-unavailable",
			"run bc serve",
			`the engine at ${engineUrl} is not reachable; start it with \`bc serve\` (or pass --port to \`bc mcp\` when several engines run)`,
		),
	);
}

/**
 * @typedef {Object} UpstreamEntry
 * @property {Client} client
 * @property {StreamableHTTPClientTransport} transport
 * @property {boolean} closed
 */

/**
 * Runs the bridge until the stdio client goes away.
 * @param {BridgeOptions} opts
 */
export async function runMcpBridge(opts) {
	const bridgeServer = new Server(
		{ name: "burpclone-bridge", version: "0.1.0" },
		{ capabilities: { tools: {} } },
	);

	/** @type {UpstreamEntry | null} */
	let upstream = null;
	/** @type {Promise<UpstreamEntry> | null} */
	let connecting = null;

	/**
	 * (Re)connect to the engine with a fresh client + transport. The bearer
	 * comes from the runtime record when available (credential rotation).
	 * @returns {Promise<UpstreamEntry>}
	 */
	const connect = () => {
		if (upstream !== null && !upstream.closed) return Promise.resolve(upstream);
		if (connecting !== null) return connecting;
		connecting = (async () => {
			const { engineUrl, credential } = currentEngineAuth(opts);
			const client = new Client(
				{ name: "burpclone-bridge", version: "0.1.0" },
				// form elicitation only: the Stage 4 approval shape. URL
				// elicitation is deliberately not claimed — a stdio client has
				// no browser to open one in.
				{ capabilities: { elicitation: { form: {} } } },
			);
			const transport = new StreamableHTTPClientTransport(
				new URL("/v1/mcp", engineUrl),
				{
					requestInit: {
						headers: { authorization: `Bearer ${credential}` },
					},
					// the SSE stream (server→client channel) reconnects with a
					// bounded backoff on its own; a dead session is rebuilt by
					// the next call through connect()
					reconnectionOptions: {
						maxRetries: 3,
						initialReconnectionDelay: 250,
						maxReconnectionDelay: 2000,
						reconnectionDelayGrowFactor: 2,
					},
				},
			);
			const entry = { client, transport, closed: false };
			transport.onclose = () => {
				entry.closed = true;
				if (upstream === entry) upstream = null;
			};
			// elicitation from the engine is relayed to the stdio client
			// verbatim; the bridge never answers for the operator
			client.setRequestHandler(ElicitRequestSchema, async (request) =>
				bridgeServer.elicitInput(request.params),
			);
			try {
				await client.connect(transport);
			} catch (err) {
				void transport.close().catch(() => {});
				throw err;
			}
			upstream = entry;
			return entry;
		})();
		return connecting.finally(() => {
			connecting = null;
		});
	};

	bridgeServer.setRequestHandler(ListToolsRequestSchema, async () => {
		const up = await connect();
		return up.client.listTools();
	});

	bridgeServer.setRequestHandler(
		CallToolRequestSchema,
		async (request, extra) => {
			/** @type {UpstreamEntry} */
			let up;
			try {
				up = await connect();
			} catch {
				return engineUnavailable(opts.engineUrl);
			}
			/** @param {Client} client */
			const call = (client) =>
				client.callTool(request.params, undefined, { signal: extra.signal });
			try {
				return await call(up.client);
			} catch (err) {
				// "session unknown" proves the engine did not process the POST —
				// the only safe case for a fresh retry. Anything else may have
				// reached the engine already: report it, never replay a send.
				// The dead entry is dropped either way, so the NEXT call
				// reconnects (an engine restart during an idle bridge costs
				// at most one failed call).
				const sessionGone =
					err instanceof StreamableHTTPError && err.code === 404;
				up.closed = true;
				if (upstream === up) upstream = null;
				if (!sessionGone) return engineUnavailable(opts.engineUrl);
				try {
					const fresh = await connect();
					return await call(fresh.client);
				} catch {
					return engineUnavailable(opts.engineUrl);
				}
			}
		},
	);

	const transport = opts.stdioTransport ?? new StdioServerTransport();
	await bridgeServer.connect(transport);

	// stdio stays open for the lifetime of the client session; the transport
	// only closes when asked to, and the client going away shows up as EOF on
	// stdin (same lifecycle contract as runMcpServer in mcp_server.js)
	await new Promise((resolveClose) => {
		const previousOnClose = transport.onclose;
		transport.onclose = () => {
			previousOnClose?.();
			resolveClose(undefined);
		};
		const onEnd = () => {
			void transport.close();
		};
		if (
			transport instanceof StdioServerTransport &&
			process.stdin.readableEnded
		) {
			onEnd();
			return;
		}
		if (transport instanceof StdioServerTransport) {
			process.stdin.once("end", onEnd);
		}
	});

	// the stdio client is gone: terminate the engine session cleanly. The
	// cast is deliberate: TS narrows `upstream` to its initializer (null)
	// because the real assignments happen inside closures.
	const left = /** @type {UpstreamEntry | null} */ (upstream);
	upstream = null;
	if (left !== null) {
		await left.transport.terminateSession().catch(() => {});
		await left.client.close().catch(() => {});
	}
}
