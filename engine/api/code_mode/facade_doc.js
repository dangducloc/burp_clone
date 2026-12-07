// The facade documentation for run_code scripts, generated from the mirror
// server's own tools/list output. Generated, not hand-written: a tool added
// to the MCP server appears here automatically, and a test asserts the doc
// mentions every registered tool — the doc cannot drift from the surface.

/**
 * One line per description: the doc stays scannable, the full text lives in
 * the tool's own MCP description.
 * @param {string | undefined} description
 * @returns {string}
 */
function oneLine(description) {
	return (description ?? "").replace(/\s+/g, " ").trim();
}

/**
 * @typedef {{ type?: string, description?: string }} JsonSchemaProperty
 * @typedef {{ properties?: Record<string, JsonSchemaProperty>, required?: string[] }} JsonSchema
 */

/**
 * Renders one argument line: `name (type) — description`, with `?` marking
 * optional arguments.
 * @param {JsonSchema | undefined} schema
 */
function renderArgs(schema) {
	const properties = schema?.properties ?? {};
	const required = new Set(schema?.required ?? []);
	const names = Object.keys(properties);
	if (names.length === 0) return "  args: none";
	return names
		.map((name) => {
			const prop = properties[name];
			const optional = required.has(name) ? "" : "?";
			const type = prop?.type ?? "any";
			const description = prop?.description ? ` — ${prop.description}` : "";
			return `    ${name}${optional} (${type})${description}`;
		})
		.join("\n");
}

/**
 * @param {Promise<InstanceType<typeof import("@modelcontextprotocol/sdk/client/index.js").Client>>} mirror
 *   the owning server's mirror client (see ./mirror.js)
 * @returns {Promise<string>}
 */
export async function buildFacadeDoc(mirror) {
	const client = await mirror;
	const { tools } = await client.listTools();
	const lines = [
		"burpclone code-mode facade",
		"",
		"Every `bc.<tool>(args)` call maps 1:1 to the MCP tool of the same name.",
		"Each returns { ok: boolean, data?: any, error?: string } — ok is false when",
		"the tool refused (out of scope, budget, not found); the call never throws.",
		"Tool results are JSON: data carries the parsed payload.",
		"console.log/info/warn/error output is collected and returned with the result.",
		"Top-level `return` ends the script; its value is the run's result.",
		"",
	];
	for (const tool of tools) {
		lines.push(`bc.${tool.name}(args)`);
		lines.push(`  ${oneLine(tool.description)}`);
		lines.push(renderArgs(/** @type {JsonSchema} */ (tool.inputSchema)));
		lines.push("");
	}
	return lines.join("\n").trimEnd();
}
