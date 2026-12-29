// Snapshot transport versioning and merge policy. The manifest is metadata,
// not authority: table names and transformations remain hardcoded in code.

// v5 (Phase 5): ws_message gains disposition/via/original_payload. Older
// snapshots stay compatible — v0-v4 ws_message rows import with the new
// columns defaulted (untouched = forwarded, no via, no original payload).
// v4 (Stage 2): verdict history and POC v1 templates join the policy. Imports
// of v0–v3 snapshots stay compatible — an older snapshot legitimately lacks
// these tables and imports as zero rows.
export const SNAPSHOT_FORMAT_VERSION = 5;

/** @type {Record<string, { policy: string, reason: string }>} */
export const SNAPSHOT_TABLE_POLICY = {
	flow: { policy: "merge_remap_ids", reason: "primary evidence" },
	flow_text: { policy: "merge_remap_flow", reason: "decoded search text" },
	passive_finding: { policy: "merge_remap_flow", reason: "evidence" },
	browser_event: { policy: "merge_remap_flow", reason: "browser evidence" },
	conn_event: { policy: "merge_remap_flow", reason: "connection evidence" },
	ws_message: { policy: "merge_remap_flow", reason: "WebSocket evidence" },
	flow_trailer: { policy: "merge_remap_flow", reason: "HTTP/2 evidence" },
	dom_sink_event: { policy: "merge_remap_flow", reason: "DOM evidence" },
	oast_token: { policy: "merge_reuse_token", reason: "OAST identity" },
	oast_interaction: { policy: "merge_remap_token", reason: "OAST evidence" },
	repeater_poc: { policy: "merge_remap_flow", reason: "non-sending hand-off" },
	scope_rule: { policy: "merge_disabled", reason: "no implicit authorization" },
	rule: { policy: "merge_disabled", reason: "no implicit mutation" },
	hook: { policy: "merge_disabled", reason: "no implicit webhook" },
	macro: { policy: "merge_reset_runtime", reason: "definition only" },
	role_profile: {
		policy: "merge_reset_runtime",
		reason:
			"names survive a snapshot import; encrypted values are reset — the operator re-configures them (bc roles set)",
	},
	intruder_job: { policy: "exclude", reason: "session execution state" },
	intruder_result: { policy: "exclude", reason: "session execution state" },
	chain_run: {
		policy: "exclude",
		reason:
			"session execution state — a merged project never carries live chain authorization; approvals die with the session (Stage 4)",
	},
	chain_step: {
		policy: "exclude",
		reason:
			"session execution state — chain steps reference their run and never travel in snapshots",
	},
	audit_log: { policy: "exclude", reason: "session append-only history" },
	control_freeze: {
		policy: "exclude",
		reason:
			"operator runtime state — a restored/merged project starts unfrozen",
	},
	audit_checkpoint: {
		policy: "exclude",
		reason:
			"session-local anchor mirror — the anchor file travels outside the snapshot",
	},
	flow_fts: { policy: "rebuild", reason: "derived from flow_text" },
	investigation: { policy: "merge_new_ids", reason: "Case Files" },
	evidence_link: { policy: "merge_remap_evidence", reason: "Case Files" },
	flow_relation: { policy: "merge_remap_flows", reason: "Case Files" },
	case_verdict: {
		policy: "merge_remap_case",
		reason:
			"conclusion history — verdict rows remap to merged case ids; a rule-derived verdict whose evidence did not travel imports already-invalidated",
	},
	poc_template: {
		policy: "merge_remap_case",
		reason:
			"POC v1 replay templates - placeholders only by construction, no credentials inside",
	},
	extension_run: {
		policy: "merge_new_ids",
		reason:
			"extension run evidence - the redacted result travels with new ids; the extension registry itself stays machine-local (never merged)",
	},
};

/**
 * @param {import("better-sqlite3").Database} db
 * @param {string} table
 */
export function snapshotTableExists(db, table) {
	return (
		db
			.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
			.get(table) !== undefined
	);
}

/**
 * @param {import("better-sqlite3").Database} snap
 * @param {string[]} missingBlobs
 */
export function writeSnapshotManifest(snap, missingBlobs = []) {
	snap.exec(`DROP TABLE IF EXISTS _export_manifest;
		CREATE TABLE _export_manifest (
			format_version INTEGER NOT NULL,
			source_schema_version INTEGER NOT NULL,
			created_ms INTEGER NOT NULL,
			policy TEXT NOT NULL CHECK (json_valid(policy)),
			missing_blobs TEXT NOT NULL CHECK (json_valid(missing_blobs))
		) STRICT`);
	snap
		.prepare("INSERT INTO _export_manifest VALUES (?, ?, ?, ?, ?)")
		.run(
			SNAPSHOT_FORMAT_VERSION,
			snap.pragma("user_version", { simple: true }),
			Date.now(),
			JSON.stringify(SNAPSHOT_TABLE_POLICY),
			JSON.stringify(missingBlobs),
		);
}

/**
 * Missing manifests are legacy v0 exports. Future formats fail explicitly.
 * @param {import("better-sqlite3").Database} snap
 */
export function readSnapshotManifest(snap) {
	const sourceSchemaVersion = snap.pragma("user_version", { simple: true });
	if (!snapshotTableExists(snap, "_export_manifest")) {
		return {
			formatVersion: 0,
			sourceSchemaVersion,
			missingBlobs: /** @type {string[]} */ ([]),
		};
	}
	const row =
		/** @type {{ format_version: number, missing_blobs: string } | undefined } */ (
			snap
				.prepare("SELECT format_version, missing_blobs FROM _export_manifest")
				.get()
		);
	if (row === undefined || !Number.isInteger(row.format_version)) {
		throw new Error("malformed project snapshot manifest");
	}
	if (row.format_version < 0 || row.format_version > SNAPSHOT_FORMAT_VERSION) {
		throw new Error(
			`unsupported project snapshot format version ${row.format_version}`,
		);
	}
	let missingBlobs;
	try {
		missingBlobs = JSON.parse(row.missing_blobs);
	} catch {
		throw new Error("malformed project snapshot manifest");
	}
	if (
		!Array.isArray(missingBlobs) ||
		missingBlobs.some((ref) => typeof ref !== "string")
	) {
		throw new Error("malformed project snapshot manifest");
	}
	return {
		formatVersion: row.format_version,
		sourceSchemaVersion,
		missingBlobs,
	};
}

/**
 * Reads a known project table. A v1 export must contain every mergeable table;
 * v0 tables are optional because older schemas did not create them yet.
 * @param {import("better-sqlite3").Database} snap
 * @param {string} table
 * @param {number} formatVersion
 * @param {"id" | "flow_id" | "name"} [orderBy]
 * @returns {Record<string, unknown>[]}
 */
export function snapshotRows(snap, table, formatVersion, orderBy = "id") {
	if (!Object.hasOwn(SNAPSHOT_TABLE_POLICY, table)) {
		throw new Error(`unknown snapshot table policy: ${table}`);
	}
	if (!snapshotTableExists(snap, table)) {
		// v0 (pre-manifest) is lenient for every table; v1 must carry the Case
		// Files tables; v2 must carry everything except role_profile, which
		// arrived with Stage 1.7 (format v3); case_verdict/poc_template arrived
		// with Stage 2 (format v4); extension_run arrived with Phase 4.1 and
		// older snapshots legitimately lack it.
		const caseTables = ["investigation", "evidence_link", "flow_relation"];
		const lenientThrough =
			formatVersion === 0
				? Number.MAX_SAFE_INTEGER
				: caseTables.includes(table)
					? 1
					: table === "role_profile"
						? 2
						: table === "case_verdict" || table === "poc_template"
							? 3
							: table === "extension_run"
								? Number.MAX_SAFE_INTEGER
								: -1;
		if (formatVersion > lenientThrough) {
			throw new Error(`malformed project snapshot: missing table ${table}`);
		}
		return [];
	}
	return /** @type {Record<string, unknown>[]} */ (
		snap.prepare(`SELECT * FROM ${table} ORDER BY ${orderBy}`).all()
	);
}

/**
 * @param {Record<string, unknown>} row
 * @param {string} column
 * @param {number} formatVersion
 * @param {unknown} legacyValue
 */
export function snapshotValue(row, column, formatVersion, legacyValue) {
	if (Object.hasOwn(row, column)) return row[column];
	if (formatVersion > 0) {
		throw new Error(`malformed project snapshot: missing column ${column}`);
	}
	return legacyValue;
}
