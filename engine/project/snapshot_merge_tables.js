// Evidence and inert configuration tables copied during live snapshot merge.
import {
	copyFlowTable,
	mapFlowId,
	requiredValue,
} from "./snapshot_merge_flows.js";
import { snapshotRows } from "./snapshot_policy.js";

/** @type {import("./snapshot_merge_flows.js").FlowTableSpec[]} */
const FLOW_TABLES = [
	{
		table: "flow_text",
		orderBy: "flow_id",
		columns: [
			"host",
			"target",
			"req_headers",
			"res_headers",
			"req_body",
			"res_body",
		],
	},
	{
		table: "passive_finding",
		columns: ["ts_ms", "check_id", "severity", "title", "detail"],
	},
	{
		table: "browser_event",
		nullableFlow: true,
		columns: [
			"tab_id",
			"frame_id",
			"initiator",
			"resource_type",
			"request_id",
			"confidence",
			"kind",
			"url",
			"ts_ms",
		],
		legacyDefaults: { kind: "correlation", url: null, ts_ms: 0 },
	},
	{
		table: "conn_event",
		nullableFlow: true,
		columns: ["ts_ms", "host", "port", "kind", "detail"],
	},
	{
		table: "ws_message",
		columns: ["direction", "opcode", "payload", "ts_ms", "size", "note"],
		legacyDefaults: { size: 0, note: null },
	},
	{
		table: "flow_trailer",
		columns: ["direction", "name", "value", "ts_ms"],
	},
	{
		table: "dom_sink_event",
		nullableFlow: true,
		columns: [
			"ts_ms",
			"sink",
			"target",
			"page_url",
			"frame_url",
			"value",
			"value_len",
			"truncated",
		],
	},
	{
		table: "repeater_poc",
		nullableFlow: true,
		columns: [
			"ts_ms",
			"name",
			"scheme",
			"port",
			"host",
			"target",
			"method",
			"req_head",
			"req_body",
			"req_body_ref",
			"req_body_len",
			"notes",
			"claimed_at",
		],
	},
];

/**
 * @param {import("better-sqlite3").Database} db
 * @param {import("better-sqlite3").Database} snap
 * @param {number} formatVersion
 * @param {Map<number, number>} flowIds
 */
export function mergeFlowTables(db, snap, formatVersion, flowIds) {
	/** @type {Record<string, number>} */
	const counts = {};
	for (const spec of FLOW_TABLES) {
		counts[spec.table] = copyFlowTable(db, snap, formatVersion, flowIds, spec);
	}
	return counts;
}

/**
 * OAST token strings are evidence identifiers. Reuse an existing live token on
 * collision, while keeping unknown interactions unknown (token_id NULL).
 * @param {import("better-sqlite3").Database} db
 * @param {import("better-sqlite3").Database} snap
 * @param {number} formatVersion
 * @param {Map<number, number>} flowIds
 */
export function mergeOastEvidence(db, snap, formatVersion, flowIds) {
	const tokens = snapshotRows(snap, "oast_token", formatVersion);
	const insertToken = db.prepare(
		`INSERT INTO oast_token (token, ts_ms, note, flow_id, label)
		 VALUES (@token, @ts_ms, @note, @flow_id, @label)`,
	);
	const findToken = db.prepare("SELECT id FROM oast_token WHERE token = ?");
	/** @type {Map<number, number>} */
	const tokenIds = new Map();
	let reused = 0;
	for (const row of tokens) {
		const token = requiredValue(row, "token", formatVersion, undefined);
		const existing = findToken.get(token);
		let newId;
		if (existing !== undefined) {
			newId = Number(/** @type {{ id: number }} */ (existing).id);
			reused += 1;
		} else {
			newId = Number(
				insertToken.run({
					token,
					ts_ms: requiredValue(row, "ts_ms", formatVersion, undefined),
					note: requiredValue(row, "note", formatVersion, undefined),
					flow_id: mapFlowId(flowIds, row.flow_id),
					label: requiredValue(row, "label", formatVersion, undefined),
				}).lastInsertRowid,
			);
		}
		tokenIds.set(Number(row.id), newId);
	}

	const interactions = snapshotRows(snap, "oast_interaction", formatVersion);
	const insertInteraction = db.prepare(
		`INSERT INTO oast_interaction (token_id, token, ts_ms, remote_addr, method,
		 path, host_header, headers, body, body_len, truncated)
		 VALUES (@token_id, @token, @ts_ms, @remote_addr, @method, @path,
		 @host_header, @headers, @body, @body_len, @truncated)`,
	);
	for (const row of interactions) {
		/** @type {Record<string, unknown>} */
		const params = {
			token_id:
				typeof row.token_id === "number"
					? (tokenIds.get(row.token_id) ?? null)
					: null,
		};
		for (const column of [
			"token",
			"ts_ms",
			"remote_addr",
			"method",
			"path",
			"host_header",
			"headers",
			"body",
			"body_len",
			"truncated",
		]) {
			params[column] = requiredValue(row, column, formatVersion, undefined);
		}
		insertInteraction.run(params);
	}
	return { tokens: tokens.length, interactions: interactions.length, reused };
}

/** @type {Array<{ table: string, columns: string[], fixed: Record<string, unknown> }>} */
const CONFIG_TABLES = [
	{
		table: "scope_rule",
		columns: ["kind", "host_regex", "path_regex", "note", "enabled"],
		fixed: { enabled: 0 },
	},
	{
		table: "rule",
		columns: ["target", "regex", "replacement", "order_index", "enabled"],
		fixed: { enabled: 0 },
	},
	{
		table: "hook",
		columns: [
			"created_ms",
			"name",
			"event",
			"url",
			"include_body",
			"redact_secrets",
			"max_bytes",
			"timeout_ms",
			"enabled",
		],
		fixed: { enabled: 0 },
	},
	{
		table: "macro",
		columns: [
			"ts_ms",
			"name",
			"request_b64",
			"extractions",
			"tokens",
			"last_run_ms",
			"last_status",
			"last_error",
			"notes",
		],
		fixed: {
			tokens: "{}",
			last_run_ms: null,
			last_status: null,
			last_error: null,
		},
	},
];

/**
 * Imported behavior is inert: scope/rules/hooks are disabled and macro runtime
 * tokens/status are reset. Definitions never become network authority implicitly.
 * @param {import("better-sqlite3").Database} db
 * @param {import("better-sqlite3").Database} snap
 * @param {number} formatVersion
 */
export function mergeConfiguration(db, snap, formatVersion) {
	/** @type {Record<string, number>} */
	const counts = {};
	for (const spec of CONFIG_TABLES) {
		const rows = snapshotRows(snap, spec.table, formatVersion);
		const insert = db.prepare(
			`INSERT INTO ${spec.table} (${spec.columns.join(", ")})
			 VALUES (${spec.columns.map((c) => `@${c}`).join(", ")})`,
		);
		for (const row of rows) {
			/** @type {Record<string, unknown>} */
			const params = {};
			for (const column of spec.columns) {
				params[column] = Object.hasOwn(spec.fixed, column)
					? spec.fixed[column]
					: requiredValue(row, column, formatVersion, undefined);
			}
			insert.run(params);
		}
		counts[spec.table] = rows.length;
	}
	return counts;
}
