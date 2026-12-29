// Flow identity remapping and generic flow-owned evidence copying.
import { randomUUID } from "node:crypto";
import { snapshotRows, snapshotValue } from "./snapshot_policy.js";

const FLOW_COLUMNS = [
	"ts_ms",
	"duration_ms",
	"source",
	"state",
	"error",
	"fidelity",
	"in_scope",
	"scheme",
	"host",
	"port",
	"method",
	"target",
	"http_version",
	"status",
	"req_content_type",
	"res_content_type",
	"req_head",
	"req_body",
	"req_body_ref",
	"req_body_len",
	"req_body_seen",
	"req_body_truncated",
	"res_head",
	"res_body",
	"res_body_ref",
	"res_body_len",
	"res_body_seen",
	"res_body_truncated",
	"tls_info",
	"tags",
	"notes",
	"exchange_id",
];

/**
 * @param {Record<string, unknown>} row
 * @param {string} column
 * @param {number} formatVersion
 * @param {unknown} legacyValue
 */
export function requiredValue(
	row,
	column,
	formatVersion,
	legacyValue,
	missingThrough = 0,
) {
	if (
		!Object.hasOwn(row, column) &&
		formatVersion > 0 &&
		formatVersion <= missingThrough
	) {
		if (legacyValue === undefined) {
			throw new Error(`unsupported legacy snapshot: missing ${column}`);
		}
		return legacyValue;
	}
	const value = snapshotValue(row, column, formatVersion, legacyValue);
	if (value === undefined) {
		throw new Error(`unsupported legacy snapshot: missing ${column}`);
	}
	return value;
}

/**
 * Inserts flows with fresh numeric IDs, then remaps redirect/edit lineage.
 * Exchange IDs remain stable unless the live project already owns the value.
 * @param {import("better-sqlite3").Database} db
 * @param {import("better-sqlite3").Database} snap
 * @param {number} formatVersion
 */
export function mergeFlows(db, snap, formatVersion) {
	const rows = snapshotRows(snap, "flow", formatVersion);
	const insert = db.prepare(
		`INSERT INTO flow (${FLOW_COLUMNS.join(", ")}, parent_flow_id)
		 VALUES (${FLOW_COLUMNS.map((c) => `@${c}`).join(", ")}, NULL)`,
	);
	const exchangeExists = db.prepare("SELECT 1 FROM flow WHERE exchange_id = ?");
	const updateParent = db.prepare(
		"UPDATE flow SET parent_flow_id = ? WHERE id = ?",
	);
	/** @type {Map<number, number>} */
	const idMap = new Map();
	/** @type {Array<{ parent: unknown, child: number }>} */
	const parents = [];
	let remappedExchangeIds = 0;
	for (const row of rows) {
		/** @type {Record<string, unknown>} */
		const params = {};
		for (const column of FLOW_COLUMNS) {
			params[column] = requiredValue(
				row,
				column,
				formatVersion,
				column === "exchange_id" ? null : undefined,
			);
		}
		if (
			typeof params.exchange_id === "string" &&
			exchangeExists.get(params.exchange_id) !== undefined
		) {
			params.exchange_id = randomUUID();
			remappedExchangeIds += 1;
		}
		const oldId = Number(row.id);
		const newId = Number(insert.run(params).lastInsertRowid);
		idMap.set(oldId, newId);
		parents.push({ parent: row.parent_flow_id, child: newId });
	}
	for (const { parent, child } of parents) {
		if (typeof parent !== "number") continue;
		const mapped = idMap.get(parent);
		if (mapped !== undefined) updateParent.run(mapped, child);
	}
	return { idMap, count: rows.length, remappedExchangeIds };
}

/**
 * @param {Map<number, number>} idMap
 * @param {unknown} oldId
 */
export function mapFlowId(idMap, oldId) {
	return typeof oldId === "number" ? (idMap.get(oldId) ?? null) : null;
}

/**
 * @typedef {Object} FlowTableSpec
 * @property {string} table
 * @property {string[]} columns
 * @property {Record<string, unknown>} [legacyDefaults]
 * @property {Record<string, number>} [legacyColumnThrough] - highest snapshot
 *   format version in which a missing column falls back to its legacy default
 * @property {"id" | "flow_id"} [orderBy]
 * @property {boolean} [nullableFlow]
 */

/**
 * Copies a hardcoded flow-dependent table through the shared flow ID map.
 * @param {import("better-sqlite3").Database} db
 * @param {import("better-sqlite3").Database} snap
 * @param {number} formatVersion
 * @param {Map<number, number>} idMap
 * @param {FlowTableSpec} spec
 */
export function copyFlowTable(db, snap, formatVersion, idMap, spec) {
	const rows = snapshotRows(
		snap,
		spec.table,
		formatVersion,
		spec.orderBy ?? "id",
	);
	const columns = ["flow_id", ...spec.columns];
	const insert = db.prepare(
		`INSERT INTO ${spec.table} (${columns.join(", ")})
		 VALUES (${columns.map((c) => `@${c}`).join(", ")})`,
	);
	/** @type {Map<number, number>} */
	const rowIds = new Map();
	let count = 0;
	for (const row of rows) {
		const flowId = mapFlowId(idMap, row.flow_id);
		if (flowId === null && spec.nullableFlow !== true) continue;
		/** @type {Record<string, unknown>} */
		const params = { flow_id: flowId };
		for (const column of spec.columns) {
			params[column] = requiredValue(
				row,
				column,
				formatVersion,
				spec.legacyDefaults?.[column],
				spec.legacyColumnThrough?.[column] ?? 0,
			);
		}
		const info = insert.run(params);
		rowIds.set(Number(row.id), Number(info.lastInsertRowid));
		count += 1;
	}
	return { count, rowIds };
}
