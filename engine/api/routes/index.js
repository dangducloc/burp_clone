/**
 * The shared route dependencies, assembled by createApiApp. Every register
 * function receives the same object so the route bodies read exactly as they
 * did inside the plugin.
 * @typedef {Object} RouteDeps
 * @property {import("../rest_serialize.js").ApiAppOptions} opts
 * @property {import("../../pipeline/hooks.js").HookRegistry} hooks
 * @property {import("../../tools/oast/manager.js").OastManager} oast
 * @property {import("../../tools/intruder/manager.js").IntruderManager} intruder
 * @property {import("../../tools/macro/manager.js").MacroManager} macros
 */

export { registerAuditRoutes } from "./audit.js";
export { registerAuthzRoutes } from "./authz.js";
export { registerBrowserRoutes } from "./browser.js";
export { registerCaRoutes } from "./ca.js";
export { registerCaseRoutes } from "./cases.js";
export { registerChainRoutes } from "./chain.js";
export { registerControlRoutes } from "./control.js";
export { registerDataRoutes } from "./data.js";
export { registerDiscoveryRoutes } from "./discovery.js";
export { registerEventRoutes } from "./events.js";
export { registerExtensionRoutes } from "./extensions.js";
export { registerHookRoutes } from "./hooks.js";
export { registerIntruderRoutes } from "./intruder.js";
export { registerMacroRoutes } from "./macro.js";
export { registerOastRoutes } from "./oast.js";
export { registerRepeaterRoutes } from "./repeater.js";
export { registerRoleRoutes } from "./roles.js";
export { registerRulesRoutes } from "./rules.js";
export { registerViewRoutes } from "./views.js";
