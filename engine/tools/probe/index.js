// Shared structured-probing helpers for MCP discovery tools.
//
// Extracted from the deleted Chat write path; kept framework-free so MCP
// (and any future AI interface) can reuse insertion-point extraction, form
// parsing, baseline materialization and probe rendering without the Chat
// confirmation pipeline.

export { baselineRequest } from "./baseline.js";
export {
	extractForms,
	runGetEndpointContext,
	selectForm,
} from "./context.js";
export { extractInsertionPoints, renderProbe } from "./points.js";
export { previewOf, resolveSendRequest } from "./write.js";
