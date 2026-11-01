export { exportRequest, toCurl, toPython } from "./format.js";

/** Formats the export endpoint accepts. */
export const EXPORT_FORMATS = /** @type {const} */ (["curl", "python"]);
