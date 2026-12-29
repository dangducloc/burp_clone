// The tool list the MCP server must expose (shared guard fixture).
//
// Stage 0.6: the SAME list is asserted in every launch mode — engine-hosted
// Streamable HTTP, the `bc mcp` stdio bridge, and standalone `bc mcp` — so
// the list lives here and both guard files import it. A new tool cannot land
// without a test (and a docs/mcp.md entry).
export const EXPECTED_TOOLS = [
	"attach_evidence",
	"cancel_chain",
	"check_scope",
	"compare",
	"crawl_target",
	"create_case",
	"decode",
	"discover_spa",
	"export_case",
	"export_request",
	"get_case",
	"get_chain",
	"get_code_api",
	"get_endpoint_context",
	"get_extension_manifest",
	"get_flow",
	"get_flow_body",
	"get_intruder_results",
	"get_sitemap",
	"get_ws_messages",
	"invoke_extension",
	"list_audit_entries",
	"list_browser_events",
	"list_dom_sinks",
	"list_extensions",
	"list_flows",
	"list_intruder_jobs",
	"list_macros",
	"list_oast_interactions",
	"list_oast_payloads",
	"list_passive_findings",
	"list_role_profiles",
	"list_scope_rules",
	"list_verdict_rules",
	"mutate_flow",
	"plan_chain",
	"record_retest",
	"run_authz_matrix",
	"run_chain",
	"run_code",
	"run_passive_scan",
	"save_poc_to_repeater",
	"search_flows",
	"send_request",
	"verify_chain",
];

/**
 * Engine tools: they open sockets (or drive the engine's browser) and record
 * flows there, so standalone mode answers them with typed
 * `capability-unavailable` errors (Stage 0.6, I-31).
 */
export const ENGINE_TOOLS = [
	"crawl_target",
	"discover_spa",
	"invoke_extension",
	"run_authz_matrix",
	"send_request",
];
