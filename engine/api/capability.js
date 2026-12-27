// Typed capability errors (Phase 3 Stage 0.6, invariant I-31).
//
// MCP exposes the SAME tool list in every launch mode; a tool whose
// capability is missing in the current mode answers with this typed error —
// never an empty/silent success, never a tool that vanishes from the list.
// The schema is shared by the MCP tools and the REST discovery route so a
// client sees one vocabulary: { code, prerequisite, message }.

/**
 * @typedef {Object} TypedEngineError
 * @property {string} code - e.g. "capability-unavailable", "engine-unavailable"
 * @property {string} prerequisite - what the operator must start or configure
 * @property {string} message - what is missing and what to do about it
 */

export const CAPABILITY_UNAVAILABLE = "capability-unavailable";

/**
 * @param {string} code
 * @param {string} prerequisite
 * @param {string} message
 * @returns {TypedEngineError}
 */
export function typedError(code, prerequisite, message) {
	return { code, prerequisite, message };
}

/**
 * The typed "this mode cannot run this tool" error.
 * @param {string} prerequisite
 * @param {string} message
 * @returns {TypedEngineError}
 */
export function capabilityError(prerequisite, message) {
	return typedError(CAPABILITY_UNAVAILABLE, prerequisite, message);
}

/**
 * MCP tool-level failure carrying a typed error as JSON (a normal result
 * with `isError: true`, so the session survives — see mcp_result.js).
 * @param {TypedEngineError} error
 * @returns {{ content: Array<{ type: "text", text: string }>, isError: true }}
 */
export function typedResult(error) {
	return {
		content: [{ type: "text", text: JSON.stringify(error, null, 2) }],
		isError: true,
	};
}

/**
 * Tools that cannot run without the live engine: they open sockets (or drive
 * the engine's browser) and record flows there. Standalone `bc mcp` lists
 * them but answers capability-unavailable — this process never sends.
 */
export const ENGINE_TOOLS = Object.freeze([
	"send_request",
	"crawl_target",
	"discover_spa",
	"invoke_extension",
	"run_authz_matrix",
]);

/**
 * Gate for standalone MCP servers: the typed refusal for engine tools, or
 * null when the tool may run locally against the project db.
 * @param {boolean} standalone
 * @returns {(tool: string) => ReturnType<typeof typedResult> | null}
 */
export function engineGate(standalone) {
	const engineTools = new Set(ENGINE_TOOLS);
	return (tool) =>
		standalone && engineTools.has(tool)
			? typedResult(
					capabilityError(
						"run bc serve",
						`${tool} needs the running engine (it opens sockets and records flows there); standalone mode serves local, non-send tools only.`,
					),
				)
			: null;
}
