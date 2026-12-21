// Shared structured-probing helpers for the MCP tools.
//
// The engine-side half of ADR-22's structured probing: the model names a
// recorded flow and one mutation, and the engine turns that into exact wire
// bytes. Kept framework-free so MCP (and any future interface) can reuse
// insertion-point extraction, form parsing, baseline materialization and
// probe rendering without a chat-style confirmation pipeline.
//
// This barrel is the public API; the siblings stay internal to the module.

export { runGetEndpointContext } from "./endpoint.js";
export { applyPathMutation, applySetPath } from "./path_mutation.js";
export { previewOf, resolveSendRequest } from "./write.js";
