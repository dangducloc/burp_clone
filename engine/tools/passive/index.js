export { runPassiveChecks } from "./checks.js";

/** Stable ids of every passive check, for UI filters and persistence. */
export const PASSIVE_CHECK_IDS = [
	"missing-content-security-policy",
	"missing-strict-transport-security",
	"missing-x-content-type-options",
	"missing-x-frame-options",
	"missing-referrer-policy",
	"missing-permissions-policy",
	"cookie-missing-httponly",
	"cookie-missing-secure",
	"version-disclosure-header",
	"version-disclosure-body",
];
