/**
 * The shared route dependencies, assembled by createApiApp. Every register
 * function receives the same object so the route bodies read exactly as they
 * did inside the plugin.
 * @typedef {Object} RouteDeps
 * @property {import("../rest_serialize.js").ApiAppOptions} opts
 * @property {import("../../pipeline/hooks.js").HookRegistry} hooks
 * @property {import("../../tools/oast/manager.js").OastManager} oast
 * @property {import("../../tools/scanner/manager.js").ScannerManager} scanner
 * @property {import("../../tools/intruder/manager.js").IntruderManager} intruder
 * @property {import("../../tools/macro/manager.js").MacroManager} macros
 * @property {import("../../chat/manager.js").ChatManager} chat
 * @property {import("../../agent/manager.js").AgentTaskManager} agentTasks
 */

export { registerBrowserRoutes } from "./browser.js";
export { registerChatRoutes } from "./chat.js";
export { registerDataRoutes } from "./data.js";
export { registerEventRoutes } from "./events.js";
export { registerHookRoutes } from "./hooks.js";
export { registerIntruderRoutes } from "./intruder.js";
export { registerMacroRoutes } from "./macro.js";
export { registerOastRoutes } from "./oast.js";
export { registerRepeaterRoutes } from "./repeater.js";
export { registerRulesRoutes } from "./rules.js";
export { registerScannerRoutes } from "./scanner.js";
export { registerViewRoutes } from "./views.js";
